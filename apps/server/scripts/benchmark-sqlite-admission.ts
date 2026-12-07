import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SqliteStateStore, type SqliteRequestTiming } from "../src/storage/sqlite/state-store.js";
import { SqliteAdmissionError } from "../src/storage/sqlite/errors.js";

const rate = Number(process.argv[2] ?? 500);
const seconds = Number(process.argv[3] ?? 15);
if (!Number.isSafeInteger(rate) || rate < 1 || !Number.isSafeInteger(seconds) || seconds < 1)
  throw new Error("Usage: benchmark-sqlite-admission.ts [operations/second] [seconds]");

function p99(values: number[]): number | null {
  const sorted = values.toSorted((left, right) => left - right);
  const value = sorted[Math.ceil(sorted.length * 0.99) - 1];
  return value === undefined ? null : Number(value.toFixed(3));
}

const timings: SqliteRequestTiming[] = [];
const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-bench-"));
const store = new SqliteStateStore({
  path: join(directory, "state.sqlite"),
  separateReader: true,
  onRequestTiming: (sample) => timings.push(sample),
});
const latencies = { append: [] as number[], update: [] as number[], lookup: [] as number[] };
const payload = "x".repeat(4096);

function dispatch(index: number) {
  const session = index % 50;
  if (index % 20 < 15)
    return {
      kind: "append" as const,
      done: store.run("INSERT INTO bench_events VALUES (?, ?, ?)", [session, index + 1, payload]),
    };
  if (index % 20 < 17)
    return {
      kind: "update" as const,
      done: store.run("UPDATE bench_sessions SET revision = revision + 1 WHERE id = ?", [session]),
    };
  return {
    kind: "lookup" as const,
    done: store.get("SELECT payload FROM bench_events WHERE session = ? AND seq = 0", [session]),
  };
}

try {
  await store.start();
  await store.batch([
    { sql: "CREATE TABLE bench_sessions (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)" },
    {
      sql: "CREATE TABLE bench_events (session INTEGER, seq INTEGER, payload TEXT, PRIMARY KEY (session, seq))",
    },
    ...Array.from({ length: 50 }, (_, id) => [
      { sql: "INSERT INTO bench_sessions VALUES (?, 0)", params: [id] },
      { sql: "INSERT INTO bench_events VALUES (?, 0, ?)", params: [id, payload] },
    ]).flat(),
  ]);
  for (let index = 0; index < 100; index++) {
    await store.get("SELECT revision FROM bench_sessions WHERE id = ?", [0]);
    await store.run("UPDATE bench_sessions SET revision = revision + 1 WHERE id = ?", [0]);
  }
  timings.length = 0;

  let withinWindow = 0;
  let peakWriterPending = 0;
  let rejected = 0;
  const errors: string[] = [];
  const inFlight = new Set<Promise<void>>();
  const counters = { append: 0, update: 0, lookup: 0 };
  const arrivalLag: number[] = [];
  const start = performance.now();
  const end = start + seconds * 1000;
  for (let index = 0; index < rate * seconds; index++) {
    const due = start + (index * 1000) / rate;
    const wait = due - performance.now();
    if (wait > 0) await delay(Math.ceil(wait));
    const launched = performance.now();
    arrivalLag.push(launched - due);
    const { kind, done } = dispatch(index);
    const task = done.then(
      () => {
        const finished = performance.now();
        latencies[kind].push(finished - launched);
        counters[kind]++;
        if (finished <= end) withinWindow++;
      },
      (error: unknown) => {
        if (error instanceof SqliteAdmissionError) rejected++;
        else errors.push(String(error));
      },
    );
    inFlight.add(task);
    void task.then(() => inFlight.delete(task));
    peakWriterPending = Math.max(peakWriterPending, store.diagnostics().writer.pending_requests);
  }
  await Promise.all(inFlight);
  const drainMs = Math.max(0, performance.now() - end);
  const measurement = timings.slice();
  const row = await store.get<{ events: number; updates: number }>(`
    SELECT (SELECT count(*) - 50 FROM bench_events) AS events,
           (SELECT sum(revision) - 100 FROM bench_sessions) AS updates
  `);
  if (row?.events !== counters.append || row.updates !== counters.update)
    throw new Error("Database counts do not match acknowledged writes");

  // Immediate burst exercises count admission separately from the paced measurement.
  const burst = await Promise.allSettled(
    Array.from({ length: 512 }, (_, id) =>
      store.run("UPDATE bench_sessions SET revision = revision + 1 WHERE id = ?", [id % 50]),
    ),
  );
  const burstRejected = burst.filter(
    (result) => result.status === "rejected" && result.reason instanceof SqliteAdmissionError,
  ).length;
  const burstCompleted = burst.filter((result) => result.status === "fulfilled").length;
  if (burstCompleted + burstRejected !== burst.length) throw new Error("Unexpected burst failure");
  const afterBurst = await store.get<{ updates: number }>(
    "SELECT sum(revision) - 100 AS updates FROM bench_sessions",
  );
  if (afterBurst?.updates !== counters.update + burstCompleted)
    throw new Error("Burst counts do not match acknowledged writes");

  const phases = (lane: SqliteRequestTiming["lane"]) => {
    const samples = measurement.filter((sample) => sample.lane === lane);
    return {
      count: samples.length,
      bytes: samples.reduce((bytes, sample) => bytes + sample.requestBytes, 0),
      admission_p99_ms: p99(samples.map((sample) => sample.admissionMs)),
      dispatch_and_queue_p99_ms: p99(samples.map((sample) => sample.dispatchAndQueueMs)),
      worker_p99_ms: p99(samples.map((sample) => sample.workerMs)),
      response_p99_ms: p99(samples.map((sample) => sample.responseMs)),
    };
  };
  console.log(
    JSON.stringify(
      {
        rate,
        seconds,
        counters,
        within_window: withinWindow,
        drain_ms: drainMs,
        rejected,
        errors,
        peak_writer_pending: peakWriterPending,
        arrival_lag_p99_ms: p99(arrivalLag),
        p99_ms: Object.fromEntries(
          Object.entries(latencies).map(([kind, values]) => [kind, p99(values)]),
        ),
        phases: { writer: phases("writer"), reader: phases("reader") },
        burst: { completed: burstCompleted, rejected: burstRejected },
      },
      null,
      2,
    ),
  );
  if (errors.length > 0 || rejected > 0) process.exitCode = 1;
} finally {
  await store.close();
  await rm(directory, { recursive: true, force: true });
}
