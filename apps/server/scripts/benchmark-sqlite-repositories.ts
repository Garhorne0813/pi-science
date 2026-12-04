import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { insertEntry, uuidv7 } from "@earendil-works/pi-agent-core/node";
import { SessionQueueRepository } from "../src/modules/session/session-queue-repository.js";
import { DurableEventStore } from "../src/runtime/events/event-store.js";
import type { JobOwnership, JobRecord } from "../src/runtime/jobs/job-types.js";
import { SqliteAdmissionError } from "../src/storage/sqlite/errors.js";
import { JobRepository } from "../src/storage/sqlite/repositories/job-repository.js";
import { WorkspaceRepository } from "../src/storage/sqlite/repositories/workspace-repository.js";
import { SqliteStateStore, type SqliteRequestTiming } from "../src/storage/sqlite/state-store.js";

const [rate, seconds, warmup, messagesPerSession, eventsPerSession] = [
  process.argv[2] ?? "500",
  process.argv[3] ?? "120",
  process.argv[4] ?? "30",
  process.argv[5] ?? "2000",
  process.argv[6] ?? "200",
].map(Number);
if (
  ![rate, seconds, warmup, messagesPerSession, eventsPerSession].every(
    (value) => Number.isSafeInteger(value) && value > 0,
  )
)
  throw new Error(
    "Usage: benchmark-sqlite-repositories.ts [rate] [seconds] [warmup seconds] [messages/session] [events/session]",
  );

const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-science-repository-benchmark-")));
const path = join(cwd, "state.sqlite");
const samples: SqliteRequestTiming[] = [];
let measuring = false;
const store = new SqliteStateStore({
  path,
  separateReader: true,
  onRequestTiming: (sample) => {
    if (measuring) samples.push(sample);
  },
});
const queue = new SessionQueueRepository(store);
const events = new DurableEventStore({}, store);
const jobs = new JobRepository(store, new WorkspaceRepository(store, true));
const jobOwnership: JobOwnership = {
  instance_id: "benchmark",
  pid: process.pid,
  process_started_at: new Date().toISOString(),
  generation: 1,
  token: "benchmark",
  heartbeat_at: new Date().toISOString(),
  lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
};
const job: JobRecord = {
  job_id: "job_0123456789abcdef",
  command: ["fixture"],
  cwd,
  surface: "benchmark",
  status: "running",
  created_at: new Date().toISOString(),
  stdout: "",
  stderr: "",
  artifact_ids: [],
  environment: {},
  requirement: {},
  ownership: jobOwnership,
};
const sessions = Array.from({ length: 50 }, () => ({
  id: uuidv7(),
  pinnedMessage: uuidv7(),
  queueEntry: uuidv7(),
  recentEvents: [] as string[],
}));
const text = "x".repeat(4096);
const appendMessage = (sessionId: string, ids: string[]) =>
  store.core(cwd, {
    action: "commit",
    sessionId,
    requestId: uuidv7(),
    writes: ids.map((id) =>
      insertEntry({
        id,
        parentId: null,
        type: "message",
        message: { role: "user", content: text, timestamp: Date.now() },
      }),
    ),
  });
async function appendEvent(session: (typeof sessions)[number]): Promise<void> {
  const result = await events.publishRecord(cwd, session.id, "bench-epoch", {
    event: "fixture",
    id: null,
    data: JSON.stringify({ text }),
    created_at: new Date().toISOString(),
  });
  if (result.outcome !== "committed" || !result.event.id) throw new Error("Event not committed");
  session.recentEvents.push(result.event.id);
  if (session.recentEvents.length > 6) session.recentEvents.shift();
}
function percentiles(values: number[]) {
  const sorted = values.toSorted((left, right) => left - right);
  const at = (fraction: number) =>
    Number(sorted[Math.ceil(sorted.length * fraction) - 1]?.toFixed(3)) || 0;
  return { samples: values.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
const kinds = [
  "eventAppend",
  "messageAppend",
  "messageLookup",
  "eventReplay",
  "queueUpdate",
  "queueRead",
  "jobUpdate",
] as const;
type Kind = (typeof kinds)[number];
function dispatch(kind: Kind, index: number) {
  const session = sessions[index % sessions.length]!;
  switch (kind) {
    case "eventAppend":
      return appendEvent(session);
    case "messageAppend":
      return appendMessage(session.id, [uuidv7()]);
    case "messageLookup":
      return store
        .core<unknown[]>(cwd, {
          action: "entries",
          sessionId: session.id,
          ids: [session.pinnedMessage],
        })
        .then((rows) => {
          if (rows.length !== 1) throw new Error("Missing message fixture");
        });
    case "eventReplay":
      return events
        .readAfter(cwd, session.id, session.recentEvents[0], 20 * 1024 * 1024)
        .then((rows) => {
          if (rows.some((row) => row.event === "stream.gap"))
            throw new Error("Unexpected event replay gap");
        });
    case "queueUpdate":
      return queue.edit(cwd, session.id, session.queueEntry, `updated-${index}`).then((updated) => {
        if (!updated.ok) throw new Error("Queue update rejected");
      });
    case "queueRead":
      return queue.read(cwd, session.id);
    case "jobUpdate":
      return jobs.heartbeat(job, jobOwnership, Date.now()).then((updated) => {
        if (updated?.status !== "running") throw new Error("Missing running job");
      });
  }
}
const mix: Kind[] = [
  ...Array<Kind>(30).fill("eventAppend"),
  "messageAppend",
  "queueRead",
  "messageLookup",
  "queueUpdate",
  "jobUpdate",
  "messageAppend",
  "queueRead",
  "messageLookup",
  "eventReplay",
  "queueUpdate",
];
async function window(length: number, record: boolean) {
  let withinWindow = 0;
  let rejected = 0;
  const errors: Record<string, number> = {};
  const inFlight = new Set<Promise<void>>();
  const latencies = new Map<Kind, number[]>(kinds.map((kind) => [kind, []]));
  const arrivalLag: number[] = [];
  const pending: number[] = [];
  const start = performance.now();
  const end = start + length * 1000;
  for (let index = 0; index < rate * length; index++) {
    const due = start + (index * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 0) await delay(wait);
    const launched = performance.now();
    if (index % rate === 0) pending.push(inFlight.size);
    const kind = mix[(index * 17) % mix.length]!;
    const task = dispatch(kind, index * 31 + Math.floor(index / mix.length)).then(
      () => {
        const finished = performance.now();
        latencies.get(kind)!.push(finished - launched);
        if (finished <= end) withinWindow++;
      },
      (error: unknown) => {
        if (error instanceof SqliteAdmissionError) rejected++;
        else {
          const key = error instanceof Error ? error.name + ": " + error.message : "unknown error";
          errors[key] = (errors[key] ?? 0) + 1;
        }
      },
    );
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
    if (record) arrivalLag.push(launched - due);
  }
  await Promise.all(inFlight);
  const completed = Object.fromEntries(
    Array.from(latencies, ([kind, values]) => [kind, values.length]),
  ) as Record<Kind, number>;
  return {
    completed,
    rejected,
    errors,
    withinWindow,
    goodput: withinWindow / (rate * length),
    pending,
    drainMs: Math.max(0, Math.round(performance.now() - end)),
    arrivalLag: percentiles(arrivalLag),
    latencyMs: Object.fromEntries(
      Array.from(latencies, ([kind, values]) => [kind, percentiles(values)]),
    ),
  };
}

try {
  await store.start();
  await jobs.save(job);
  for (const session of sessions) {
    await store.core(cwd, {
      action: "create",
      sessionId: session.id,
      ownership: { purpose: "conversation" },
    });
    await queue.enqueue(cwd, session.id, { id: session.queueEntry, text: "waiting" });
    for (let offset = 0; offset < messagesPerSession; offset += 100) {
      await appendMessage(
        session.id,
        Array.from({ length: Math.min(100, messagesPerSession - offset) }, (_, index) =>
          offset + index === 0 ? session.pinnedMessage : uuidv7(),
        ),
      );
    }
    for (let index = 0; index < eventsPerSession; index++) {
      await appendEvent(session);
    }
  }
  const loaded = await window(warmup, false);
  measuring = true;
  const result = await window(seconds, true);
  measuring = false;
  const contents = await store.get<{ messages: number; events: number }>(
    `SELECT (SELECT count(*) FROM core_entries WHERE entry_type = 'message') AS messages,
            (SELECT sum(last_ordinal) FROM session_streams) AS events`,
  );
  const writesMatch =
    contents?.messages ===
      sessions.length * messagesPerSession +
        loaded.completed.messageAppend +
        result.completed.messageAppend &&
    contents?.events ===
      sessions.length * eventsPerSession +
        loaded.completed.eventAppend +
        result.completed.eventAppend;
  const completed = Object.values(result.completed).reduce((total, count) => total + count, 0);
  const errors = Object.values(result.errors).reduce((total, count) => total + count, 0);
  const accounted = completed + result.rejected + errors === rate * seconds;
  const sqliteValid =
    (await store.all("PRAGMA foreign_key_check")).length === 0 &&
    (await store.get<{ integrity_check: string }>("PRAGMA integrity_check"))?.integrity_check ===
      "ok";
  console.log(
    JSON.stringify(
      {
        rate,
        seconds,
        warmup,
        messagesPerSession,
        eventsPerSession,
        sessions: sessions.length,
        cpu: availableParallelism(),
        node: process.version,
        platform: process.platform,
        databaseBytes: (await stat(path)).size,
        walBytes: (await stat(path + "-wal")).size,
        rssBytes: process.memoryUsage().rss,
        contents,
        writesMatch,
        accounted,
        sqliteValid,
        ...result,
        phasesMs: {
          admission: percentiles(samples.map((sample) => sample.admissionMs)),
          writerQueue: percentiles(
            samples
              .filter((sample) => sample.lane === "writer")
              .map((sample) => sample.dispatchAndQueueMs),
          ),
          writerProcessing: percentiles(
            samples.filter((sample) => sample.lane === "writer").map((sample) => sample.workerMs),
          ),
          response: percentiles(samples.map((sample) => sample.responseMs)),
        },
      },
      null,
      2,
    ),
  );
  if (
    !writesMatch ||
    !accounted ||
    !sqliteValid ||
    errors ||
    result.rejected ||
    result.goodput < 0.99 ||
    loaded.rejected ||
    Object.keys(loaded.errors).length
  )
    process.exitCode = 1;
} finally {
  await store.close();
  await rm(cwd, { recursive: true, force: true });
}
