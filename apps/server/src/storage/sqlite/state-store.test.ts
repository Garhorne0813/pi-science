import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import {
  BACKGROUND_CONTEXT,
  JsonlSessionRepo,
  NodeExecutionEnv,
} from "@earendil-works/pi-agent-core/node";
import {
  persistArtifactBytes,
  resolveArtifactContent,
} from "../../runtime/artifacts/artifact-content-store.js";
import { appendJsonLine, metadataRoot, workspaceFile } from "../persistence.js";
import { SessionQueueRepository } from "../../modules/session/session-queue-repository.js";
import { AgentSessionRegistry } from "../../runtime/agent/agent-session-registry.js";
import { AgentSessionRepository } from "../../runtime/agent/agent-session-repository.js";
import { PromptRequestRepository } from "../../runtime/node/prompt-request-repository.js";
import { SteerRequestLedger } from "../../runtime/node/steer-request-ledger.js";
import { SessionTitleRepository } from "../../runtime/node/session-titles.js";
import { ExecutionRepository } from "../../runtime/executions/execution-repository.js";
import { MemoryService } from "../../memory/service.js";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobRecord } from "../../runtime/jobs/job-coordinator.js";
import { JobRepository } from "./repositories/job-repository.js";
import { WorkspaceRepository } from "./repositories/workspace-repository.js";
import { loadMigrations } from "./migrations.js";
import type { CoreCommand } from "./core-session-command.js";
import { InMemorySqliteStateStore, SqliteStateStore } from "./state-store.js";

const stores: SqliteStateStore[] = [];
const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function store(): Promise<InMemorySqliteStateStore> {
  const value = new InMemorySqliteStateStore();
  stores.push(value);
  await value.start();
  return value;
}

function completedJob(cwd: string): JobRecord {
  return {
    job_id: "job_1234567890abcdef",
    command: [process.execPath, "-e", "process.exit(0)"],
    cwd,
    surface: "local",
    status: "succeeded",
    created_at: new Date(1_000).toISOString(),
    started_at: new Date(1_100).toISOString(),
    ended_at: new Date(1_200).toISOString(),
    return_code: 0,
    stdout: "",
    stderr: "",
    artifact_ids: [],
    environment: {},
    requirement: {},
  };
}

function runningJob(cwd: string): JobRecord {
  return {
    job_id: "job_fedcba0987654321",
    command: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
    cwd,
    surface: "local",
    status: "running",
    created_at: new Date(2_000).toISOString(),
    started_at: new Date(2_100).toISOString(),
    return_code: null,
    stdout: "source-only",
    stderr: "",
    artifact_ids: [],
    environment: {},
    requirement: {},
  };
}

describe("SQLite state store", () => {
  it("preserves dev 0011 Memory history without replaying legacy transcripts during upgrade", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-memory-upgrade-"));
    directories.push(cwd);
    // The legacy repository falls back to a standalone Store in the config home.
    // Keep it inside the fixture so a running app's instance lock cannot block it.
    vi.stubEnv("PI_SCIENCE_HOME", join(cwd, "state"));
    const path = join(cwd, "state.sqlite");
    await mkdir(join(cwd, ".pi-science"));
    await writeFile(join(cwd, "evidence.txt"), "Reproducible result");
    const migrations = await loadMigrations();
    const original = new SqliteStateStore({
      path,
      migrations: migrations.filter(({ version }) => version <= 11),
    });
    const upgraded = new SqliteStateStore({ path, separateReader: true });
    stores.push(original, upgraded);
    const memory = (state: SqliteStateStore, sessions: AgentSessionRepository) =>
      new MemoryService(
        state,
        new WorkspaceRepository(state),
        sessions,
        new ExecutionRepository(state),
      );
    await original.start();
    expect(original.diagnostics()).toMatchObject({ schema_version: 11 });
    const legacySessions = new AgentSessionRepository();
    const oldMemory = memory(original, legacySessions);
    const { context } = await oldMemory.context(cwd);
    const content = await oldMemory.validateContent(cwd, context, {
      scope: "project",
      kind: "finding",
      title: "Reproduction",
      body: "The experiment reproduced the result.",
      evidenceLevel: "observed",
      sources: [{ kind: "file", locator: "evidence.txt" }],
    });
    const { record } = await oldMemory.command(context, "write", { content });
    expect(record).toBeDefined();
    const version = {
      id: record!.id,
      expectedRevision: record!.revision,
      contentHash: record!.contentHash,
    };
    await oldMemory.command(context, "approve", version);
    const approved = (await oldMemory.command(context, "read", { id: version.id })).record;
    const { proposal } = await oldMemory.command(context, "write", {
      ...version,
      expectedRevision: approved.revision,
      contentHash: approved.contentHash,
      operation: "replace",
      content: { ...content, body: "A second experiment reproduced the result." },
    });
    expect(proposal).toBeDefined();
    await oldMemory.command(context, "approve", {
      proposalId: proposal!.id,
      expectedRevision: proposal!.expectedRevision,
      contentHash: proposal!.contentHash,
    });
    const current = await oldMemory.command(context, "read", { id: version.id });
    const history = await oldMemory.command(context, "history", { id: version.id });
    expect(history.revisions).toHaveLength(2);
    expect(history.reviews.length).toBeGreaterThan(0);
    expect(history.revisions[0]).toMatchObject({ sources: content.sources });

    const env = new NodeExecutionEnv({ cwd });
    const legacyRepo = new JsonlSessionRepo({
      fileSystem: env,
      sessionsRoot: join(metadataRoot(cwd), "agent-sessions"),
    });
    const [sessionId, messageId] = await (async () => {
      const ctx = BACKGROUND_CONTEXT;
      try {
        const session = await legacyRepo.create({ cwd }, ctx);
        try {
          const branch = await session.createBranch("main", null, ctx);
          const messageId = await branch.appendMessage(
            { role: "user", content: "The calibration curve was linear.", timestamp: 1000 },
            ctx,
          );
          return [session.metadata.id, messageId] as const;
        } finally {
          await session.close(ctx);
        }
      } finally {
        await legacyRepo.close(ctx);
        await env.cleanup(ctx);
      }
    })();
    const transcript = await legacySessions.findSession(cwd, sessionId);
    expect(transcript?.kind).toBe("file");
    if (transcript?.kind !== "file") throw new Error("Missing legacy transcript");
    const bytes = await readFile(transcript.path);
    const transcriptMemories = [];
    for (const { kind, locator, query } of [
      { kind: "message", locator: `${sessionId}@${messageId}`, query: "calibration" },
      { kind: "session", locator: sessionId, query: "interpolation" },
    ] as const) {
      const verified = await oldMemory.validateContent(cwd, context, {
        ...content,
        title: query,
        body: `The ${query} check passed.`,
        sources: [...content.sources, { kind, locator }],
      });
      const { record } = await oldMemory.command(context, "write", { content: verified });
      if (!record) throw new Error(`Missing ${kind} Memory record`);
      const { id, revision, contentHash } = record;
      await oldMemory.command(context, "approve", { id, expectedRevision: revision, contentHash });
      const saved = await oldMemory.command(context, "read", { id });
      expect(saved.record.status).toBe("active");
      expect((await oldMemory.recall(cwd, context, { q: query })).records).toEqual([
        expect.objectContaining({ id }),
      ]);
      transcriptMemories.push({
        id,
        query,
        saved,
        history: await oldMemory.command(context, "history", { id }),
      });
    }

    const read = (state: SqliteStateStore) =>
      state.all("SELECT version, name, checksum FROM schema_migrations ORDER BY version");
    const originals = await read(original);
    await original.close();

    await upgraded.start();
    expect(upgraded.diagnostics()).toMatchObject({ schema_version: 21, journal_mode: "wal" });
    expect((await read(upgraded)).slice(0, 11)).toEqual(originals);
    expect(await upgraded.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(await upgraded.all("PRAGMA foreign_key_check")).toEqual([]);
    const sqliteSessions = new AgentSessionRepository(new AgentSessionRegistry(upgraded), upgraded);
    const newMemory = memory(upgraded, sqliteSessions);
    const { context: reopened } = await newMemory.context(cwd);
    expect(reopened.projectId).toBe(context.projectId);
    expect(await newMemory.command(reopened, "read", { id: version.id })).toEqual(current);
    expect(await newMemory.command(reopened, "history", { id: version.id })).toEqual(history);
    expect((await newMemory.recall(cwd, reopened, { q: "reproduction" })).records).toEqual([
      expect.objectContaining({ id: version.id }),
    ]);
    for (const { id, query, saved, history } of transcriptMemories) {
      expect((await newMemory.recall(cwd, reopened, { q: query })).records).toEqual([]);
      expect(await newMemory.command(reopened, "read", { id })).toEqual(saved);
      expect(await newMemory.command(reopened, "history", { id })).toEqual(history);
    }
    expect(await sqliteSessions.findSession(cwd, sessionId)).toBeNull();
    expect(await sqliteSessions.messages(cwd, sessionId)).toEqual([]);
    expect(await upgraded.get("SELECT count(*) AS count FROM core_sessions")).toEqual({ count: 0 });
    expect(await upgraded.get("SELECT count(*) AS count FROM core_entries")).toEqual({ count: 0 });
    expect(await readFile(transcript.path)).toEqual(bytes);
  }, 20_000);

  it("replays a 0020 commit receipt durably after upgrading to 0021", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-science-replay-migration-")));
    directories.push(cwd);
    const path = join(cwd, "state.sqlite");
    const migrations = await loadMigrations();
    const original = new SqliteStateStore({ path, migrations: migrations.slice(0, -1) });
    const upgraded = new SqliteStateStore({ path });
    stores.push(original, upgraded);
    await original.start();
    expect(original.diagnostics().schema_version).toBe(20);
    const sessionId = "legacy-receipt";
    await original.core(cwd, {
      action: "create",
      sessionId,
      ownership: { purpose: "conversation" },
    });
    const commit: CoreCommand = {
      action: "commit",
      sessionId,
      requestId: "11111111-1111-4111-8111-111111111111",
      writes: [{ kind: "list", op: "append", namespace: "fixture", key: "items", value: "once" }],
    };
    const saved = await original.core(cwd, commit);
    await original.close();
    await upgraded.start();
    expect(upgraded.diagnostics().schema_version).toBe(21);
    expect(await upgraded.core(cwd, commit)).toEqual(saved);
    expect(await upgraded.all("SELECT replay_sync FROM core_commits")).toEqual([
      { replay_sync: 1 },
    ]);
    expect(await upgraded.all("SELECT payload_json FROM core_list_elements")).toEqual([
      { payload_json: '"once"' },
    ]);
  });

  it("routes disk queries to a read-only connection after migrations", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-readers-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      separateReader: true,
    });
    stores.push(state);
    await state.start();
    expect(await state.get("PRAGMA query_only")).toEqual({ query_only: 1 });
    await state.run("CREATE TABLE read_route_fixture (id INTEGER PRIMARY KEY, value TEXT)");
    await state.run("INSERT INTO read_route_fixture VALUES (?, ?)", [1, "committed"]);
    expect(await state.all("SELECT * FROM read_route_fixture")).toEqual([
      { id: 1, value: "committed" },
    ]);
    await expect(
      state.get("UPDATE read_route_fixture SET value = 'unexpected' RETURNING value"),
    ).rejects.toThrow(/readonly/i);
    const closing = state.close();
    await closing;
    await expect(state.get("SELECT 1")).rejects.toMatchObject({ code: "SQLITE_CLOSED" });
    await state.start();
    expect(await state.get("SELECT value FROM read_route_fixture")).toEqual({ value: "committed" });
  });

  it("bounds the writer FIFO without blocking readers or dropping accepted writes on close", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-count-limit-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      separateReader: true,
      admission: { maxPendingRequests: 2 },
      workerPath: new URL("./test-fixtures/gated-worker.ts", import.meta.url),
    });
    stores.push(state);
    await state.start();
    await state.run("CREATE TABLE admission_fixture (value TEXT NOT NULL)");

    const release = join(directory, "release");
    const first = state.run("INSERT INTO admission_fixture VALUES (?) /* gate */", [
      release,
      "first",
    ]);
    const second = state.run("INSERT INTO admission_fixture VALUES (?)", ["second"]);
    try {
      await expect(
        state.run("INSERT INTO admission_fixture VALUES ('rejected')"),
      ).rejects.toMatchObject({
        code: "SQLITE_OVERLOADED",
        kind: "unavailable",
      });
      expect(state.diagnostics()).toMatchObject({
        status: "ready",
        writer: {
          pending_requests: 2,
          rejected_requests: 1,
          oldest_request_ms: expect.any(Number),
        },
        reader: { pending_requests: 0, rejected_requests: 0 },
      });
      expect(await state.all("SELECT value FROM admission_fixture")).toEqual([]);
    } finally {
      const close = state.close();
      await writeFile(release, "");
      await Promise.all([first, second, close]);
    }
    expect(state.diagnostics().writer).toMatchObject({ pending_requests: 0, pending_bytes: 0 });
    await state.start();
    expect(await state.all("SELECT value FROM admission_fixture ORDER BY rowid")).toEqual([
      { value: "first" },
      { value: "second" },
    ]);
  }, 20_000);

  it("bounds total pending bytes and the encoded size of one request, then frees capacity on ACK", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-byte-limit-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      admission: { maxPendingBytes: 1_024, maxRequestBytes: 900 },
      workerPath: new URL("./test-fixtures/gated-worker.ts", import.meta.url),
    });
    stores.push(state);
    await state.start();
    await state.run("CREATE TABLE binary_fixture (value BLOB NOT NULL)");

    const release = join(directory, "release");
    const insert = "INSERT INTO binary_fixture VALUES (?)";
    const payload = new Uint8Array(600);
    const accepted = state.run(`${insert} /* gate */`, [release, payload]);
    try {
      await expect(state.run(insert, [payload])).rejects.toMatchObject({
        code: "SQLITE_OVERLOADED",
      });
      await expect(
        state.batch([{ sql: insert, params: [new Uint8Array(1_000)] }]),
      ).rejects.toMatchObject({
        code: "SQLITE_REQUEST_TOO_LARGE",
        kind: "invalid_input",
      });
      const writer = state.diagnostics().writer;
      expect(writer).toMatchObject({ pending_requests: 1, rejected_requests: 2 });
      expect(writer.pending_bytes).toBeGreaterThan(payload.byteLength);
      expect(writer.pending_bytes).toBeLessThanOrEqual(900);
    } finally {
      await writeFile(release, "");
      await accepted;
    }
    expect(state.diagnostics().writer).toMatchObject({ pending_bytes: 0, oldest_request_ms: null });
    await state.run(insert, [payload]);
    expect(await state.get("SELECT count(*) AS count FROM binary_fixture")).toEqual({ count: 2 });
  }, 20_000);

  it("reads committed snapshots while the writer is gated and drains work on close", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-isolation-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      separateReader: true,
      workerPath: new URL("./test-fixtures/gated-worker.ts", import.meta.url),
    });
    stores.push(state);
    await state.start();
    await state.run("CREATE TABLE snapshot_fixture (value TEXT NOT NULL)");
    await state.run("INSERT INTO snapshot_fixture VALUES ('committed')");
    await state.run("BEGIN IMMEDIATE");
    await state.run("INSERT INTO snapshot_fixture VALUES ('uncommitted')");

    const releaseRollback = join(directory, "release-rollback");
    const rollback = state.run("ROLLBACK /* gate */", [releaseRollback]);
    try {
      expect(await state.all("SELECT value FROM snapshot_fixture")).toEqual([
        { value: "committed" },
      ]);
      expect(state.diagnostics().pending_requests).toBe(1);
    } finally {
      await writeFile(releaseRollback, "");
      await rollback;
    }
    expect(await state.all("SELECT value FROM snapshot_fixture")).toEqual([{ value: "committed" }]);

    const releaseInsert = join(directory, "release-insert");
    const insert = state.run("INSERT INTO snapshot_fixture VALUES ('drained') /* gate */", [
      releaseInsert,
    ]);
    const read = state.get("SELECT value FROM snapshot_fixture");
    const close = state.close();
    try {
      await expect(read).resolves.toEqual({ value: "committed" });
      await expect(state.get("SELECT 1")).rejects.toMatchObject({ code: "SQLITE_CLOSED" });
    } finally {
      await writeFile(releaseInsert, "");
      await Promise.all([insert, close]);
    }
    await state.start();
    expect(await state.all("SELECT value FROM snapshot_fixture ORDER BY rowid")).toEqual([
      { value: "committed" },
      { value: "drained" },
    ]);
  }, 20_000);

  it("drains a gated write past its query deadline once shutdown starts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-drain-deadline-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      queryTimeoutMs: 1_000,
      workerPath: new URL("./test-fixtures/gated-worker.ts", import.meta.url),
    });
    stores.push(state);
    await state.start();
    await state.run("CREATE TABLE drain_fixture (value TEXT NOT NULL)");
    const release = join(directory, "release");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const insert = state.run("INSERT INTO drain_fixture VALUES ('acknowledged') /* gate */", [
      release,
    ]);
    const acknowledged = expect(insert).resolves.toMatchObject({ changes: 1 });
    // Attach a handler now so a regression cannot leave a temporarily unhandled rejection.
    void acknowledged.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    const close = state.close();
    try {
      await vi.advanceTimersByTimeAsync(500);
      expect(state.diagnostics().pending_requests).toBe(2);
    } finally {
      try {
        await writeFile(release, "");
        await Promise.all([acknowledged, close]);
      } finally {
        vi.useRealTimers();
      }
    }
    await state.start();
    expect(await state.all("SELECT value FROM drain_fixture")).toEqual([{ value: "acknowledged" }]);
  }, 20_000);

  it("terminates a gated writer at the shutdown deadline and reports its outcome as unknown", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-shutdown-timeout-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      queryTimeoutMs: 1_000,
      workerPath: new URL("./test-fixtures/gated-worker.ts", import.meta.url),
    });
    stores.push(state);
    await state.start();
    await state.run("CREATE TABLE drain_fixture (value TEXT NOT NULL)");
    const release = join(directory, "release");
    const insert = state.run("INSERT INTO drain_fixture VALUES ('unacknowledged') /* gate */", [
      release,
    ]);
    const close = state.close();
    await expect(insert).rejects.toMatchObject({
      code: "SQLITE_TIMEOUT",
      message: expect.stringContaining("outcome unknown"),
    });
    await writeFile(release, "");
    await close;
    await state.start();
    expect(await state.all("SELECT value FROM drain_fixture")).toEqual([]);
  }, 20_000);

  it("fails the disk store closed when its reader times out and recovers on restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-reader-timeout-"));
    directories.push(directory);
    const state = new SqliteStateStore({
      path: join(directory, "state.sqlite"),
      separateReader: true,
      queryTimeoutMs: 1_000,
      workerPath: new URL("./test-fixtures/gated-worker.ts", import.meta.url),
    });
    stores.push(state);
    await state.start();
    await expect(state.get("SELECT 1 /* stall */")).rejects.toMatchObject({
      code: "SQLITE_TIMEOUT",
    });
    expect(state.diagnostics()).toMatchObject({ status: "failed", error_code: "SQLITE_TIMEOUT" });
    await expect(state.run("CREATE TABLE unavailable (id INTEGER)")).rejects.toMatchObject({
      code: "SQLITE_TIMEOUT",
    });
    await expect(state.start()).rejects.toMatchObject({ code: "SQLITE_TIMEOUT" });
    await state.close();
    await state.start();
    expect(await state.get("SELECT 1 AS value")).toEqual({ value: 1 });
  }, 20_000);

  it("starts the worker, applies migrations, and rolls back a failed batch", async () => {
    const state = await store();
    expect(state.diagnostics()).toMatchObject({ status: "ready", schema_version: 21 });
    expect(
      await state.get("SELECT name FROM sqlite_master WHERE name = 'legacy_imports'"),
    ).toBeNull();

    await expect(
      state.batch([
        {
          sql: "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES (?, ?, 1, 1, 1, 1)",
          params: ["project-one", "one"],
        },
        {
          sql: "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES (?, ?, 1, 1, 1, 1)",
          params: ["project-one", "duplicate"],
        },
      ]),
    ).rejects.toThrow();

    expect(await state.get<{ count: number }>("SELECT COUNT(*) AS count FROM projects")).toEqual({
      count: 0,
    });
  });

  it("atomically persists a current Job with its Execution and published Artifact across restart", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-current-state-"));
    directories.push(cwd);
    const job = completedJob(await realpath(cwd));
    job.execution_id = "execution-current-job";
    job.artifact_ids = ["current-table"];
    const contents = Buffer.from("value\n42\n");
    const sha256 = createHash("sha256").update(contents).digest("hex");
    await persistArtifactBytes(job.cwd, sha256, contents);
    await appendJsonLine(workspaceFile(job.cwd, "artifacts.jsonl"), {
      artifact_id: "current-table",
      version: 1,
      path: "current-table.csv",
      sha256,
    });
    const state = new SqliteStateStore({ path: join(cwd, "state.sqlite") });
    stores.push(state);
    await state.start();
    const jobs = new JobRepository(state);
    const execution = {
      kind: "job",
      surface: "local",
      producer: "fixture",
      correlation: { job_id: job.job_id },
      artifacts: [{ artifact_id: "current-table", version: 1, relation: "output" }],
    } as const;
    const input = { ...execution, artifacts: [...execution.artifacts] };
    await state.run(`CREATE TRIGGER reject_fixture BEFORE INSERT ON execution_records
      BEGIN SELECT RAISE(ABORT, 'fixture execution failure'); END`);
    await expect(jobs.save(job, input)).rejects.toThrow();
    expect(await jobs.get(job.cwd, job.job_id)).toBeNull();
    await state.run("DROP TRIGGER reject_fixture");
    await jobs.save(job, input);
    await state.close();
    await state.start();
    expect(await jobs.get(job.cwd, job.job_id)).toMatchObject({
      execution_id: job.execution_id,
      artifact_ids: job.artifact_ids,
    });
    expect(await new ExecutionRepository(state).get(job.cwd, job.execution_id)).toMatchObject({
      status: "succeeded",
      correlation: execution.correlation,
      artifacts: execution.artifacts,
    });
    const artifact = await resolveArtifactContent(job.cwd, "current-table.csv", sha256);
    try {
      expect(await artifact.handle.readFile()).toEqual(contents);
    } finally {
      await artifact.handle.close();
    }
  }, 15_000);

  it("rejects a mismatched migration checksum on reopen", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-checksum-mismatch-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const initial = new SqliteStateStore({ path });
    let reopened: SqliteStateStore | undefined;
    try {
      await initial.start();
      await initial.run("UPDATE schema_migrations SET checksum = ? WHERE version = 3", [
        "0".repeat(64),
      ]);
      await initial.close();

      reopened = new SqliteStateStore({ path });
      await expect(reopened.start()).rejects.toThrow(
        "SQLite migration checksum mismatch at version 3",
      );
    } finally {
      await reopened?.close();
      await initial.close();
    }
  }, 15_000);

  it("waits for a failed worker across concurrent closes and can restart afterward", async () => {
    const state = new InMemorySqliteStateStore();
    let allowWorkerExit!: () => void;
    const workerExitGate = new Promise<void>((resolve) => {
      allowWorkerExit = resolve;
    });
    const terminateWorker = Worker.prototype.terminate;
    const terminate = vi
      .spyOn(Worker.prototype, "terminate")
      .mockImplementationOnce(async function (this: Worker) {
        await workerExitGate;
        return terminateWorker.call(this);
      });
    const postMessage = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(() => {
      throw new Error("injected migration request failure");
    });

    try {
      await expect(state.start()).rejects.toThrow("injected migration request failure");
      expect(state.diagnostics().status).toBe("failed");
      expect(terminate).toHaveBeenCalledTimes(1);

      let completedCloses = 0;
      const firstClose = state.close().then(() => {
        completedCloses++;
      });
      const secondClose = state.close().then(() => {
        completedCloses++;
      });
      try {
        await setImmediate();
        expect(completedCloses).toBe(0);
        expect(state.diagnostics().status).toBe("closing");
      } finally {
        allowWorkerExit();
        await Promise.all([firstClose, secondClose]);
      }

      expect(completedCloses).toBe(2);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(state.diagnostics().status).toBe("closed");

      await state.start();
      expect(state.diagnostics().status).toBe("ready");
      expect(await state.get("SELECT 1 AS value")).toEqual({ value: 1 });
    } finally {
      allowWorkerExit();
      postMessage.mockRestore();
      terminate.mockRestore();
      await state.close();
    }
  }, 15_000);

  it("migrates project MCP bindings and tool grants into global connector settings", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-mcp-global-migration-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const migrations = await loadMigrations();
    const legacy = new SqliteStateStore({ path, migrations: migrations.slice(0, 2) });
    let upgraded: SqliteStateStore | undefined;
    try {
      await legacy.start();
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-1', 'one', 1, 1, 1, 1)",
      );
      await legacy.run(
        `INSERT INTO mcp_connectors (connector_id, name, display_name, description, source, transport, endpoint_url, command, args_json, socket_path, runtime_config_json, credential_ref, revision, created_at, updated_at)
         VALUES ('mcp-1', 'papers', 'Papers', '', 'custom', 'stdio', NULL, 'node', '[]', NULL, '{"lifecycle":"lazy","expose_resources":true,"include_tools":[],"exclude_tools":[],"environment":{},"headers":{},"auth":"none","allow_private":false}', NULL, 1, 1, 1)`,
      );
      await legacy.run(
        "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES ('project-1', 'mcp-1', 1, '[\"search\"]', '[]', 'custom', 1, 1, 2)",
      );
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-1', 'mcp-1', 'search', 'allow', 3)",
      );
      await legacy.close();

      upgraded = new SqliteStateStore({ path });
      await upgraded.start();
      expect(
        await upgraded.get(
          "SELECT enabled, include_tools_json, approval_mode FROM mcp_connectors WHERE connector_id = 'mcp-1'",
        ),
      ).toEqual({ enabled: 1, include_tools_json: '["search"]', approval_mode: "custom" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_global_tool_grants WHERE connector_id = 'mcp-1' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_project_tool_grants WHERE project_id = 'project-1' AND connector_id = 'mcp-1' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await upgraded.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('mcp_project_bindings', 'mcp_tool_grants')",
        ),
      ).toEqual({ count: 0 });
    } finally {
      await upgraded?.close();
      await legacy.close();
    }
  }, 15_000);

  it("records scope conflicts and fails closed instead of selecting one project policy", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-mcp-conflict-migration-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const migrations = await loadMigrations();
    const legacy = new SqliteStateStore({ path, migrations: migrations.slice(0, 2) });
    let upgraded: SqliteStateStore | undefined;
    try {
      await legacy.start();
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-1', 'one', 1, 1, 1, 1)",
      );
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-2', 'two', 1, 1, 1, 1)",
      );
      await legacy.run(
        `INSERT INTO mcp_connectors (connector_id, name, display_name, description, source, transport, endpoint_url, command, args_json, socket_path, runtime_config_json, credential_ref, revision, created_at, updated_at)
         VALUES ('mcp-conflict', 'conflict', 'Conflict', '', 'custom', 'stdio', NULL, 'node', '[]', NULL, '{"lifecycle":"lazy","expose_resources":true,"include_tools":[],"exclude_tools":[],"environment":{},"headers":{},"auth":"none","allow_private":false}', NULL, 1, 1, 1)`,
      );
      await legacy.run(
        "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES ('project-1', 'mcp-conflict', 1, '[\"search\"]', '[]', 'custom', 1, 1, 2)",
      );
      await legacy.run(
        "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES ('project-2', 'mcp-conflict', 0, '[\"other\"]', '[]', 'ask', 1, 1, 3)",
      );
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-1', 'mcp-conflict', 'search', 'allow', 4)",
      );
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-2', 'mcp-conflict', 'search', 'deny', 5)",
      );
      await legacy.close();

      upgraded = new SqliteStateStore({ path });
      await upgraded.start();
      expect(
        await upgraded.get(
          "SELECT enabled, include_tools_json, approval_mode FROM mcp_connectors WHERE connector_id = 'mcp-conflict'",
        ),
      ).toEqual({ enabled: 0, include_tools_json: "[]", approval_mode: "ask" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_global_tool_grants WHERE connector_id = 'mcp-conflict' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "ask" });
      expect(
        await upgraded.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM mcp_scope_migration_conflicts WHERE connector_id = 'mcp-conflict'",
        ),
      ).toEqual({ count: 4 });
      const conflict = await upgraded.get<{ project_ids_json: string }>(
        "SELECT project_ids_json FROM mcp_scope_migration_conflicts WHERE connector_id = 'mcp-conflict' AND conflict_kind = 'tool_grant' AND tool_name = 'search'",
      );
      expect(JSON.parse(conflict!.project_ids_json)).toEqual(
        expect.arrayContaining(["project-1", "project-2"]),
      );
      expect(
        await upgraded.all(
          "SELECT project_id, decision FROM mcp_project_tool_grants WHERE connector_id = 'mcp-conflict' AND tool_name = 'search' ORDER BY project_id",
        ),
      ).toEqual([
        { project_id: "project-1", decision: "allow" },
        { project_id: "project-2", decision: "deny" },
      ]);
    } finally {
      await upgraded?.close();
      await legacy.close();
    }
  }, 15_000);

  it("does not promote a tool grant that was absent from another project", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-mcp-missing-grant-migration-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const migrations = await loadMigrations();
    const legacy = new SqliteStateStore({ path, migrations: migrations.slice(0, 2) });
    stores.push(legacy);
    let upgraded: SqliteStateStore | undefined;
    try {
      await legacy.start();
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-1', 'one', 1, 1, 1, 1)",
      );
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-2', 'two', 1, 1, 1, 1)",
      );
      await legacy.run(
        `INSERT INTO mcp_connectors (connector_id, name, display_name, description, source, transport, endpoint_url, command, args_json, socket_path, runtime_config_json, credential_ref, revision, created_at, updated_at)
         VALUES ('mcp-partial', 'partial', 'Partial', '', 'custom', 'stdio', NULL, 'node', '[]', NULL, '{"lifecycle":"lazy","expose_resources":true,"include_tools":[],"exclude_tools":[],"environment":{},"headers":{},"auth":"none","allow_private":false}', NULL, 1, 1, 1)`,
      );
      for (const project of ["project-1", "project-2"]) {
        await legacy.run(
          "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES (?, 'mcp-partial', 1, '[]', '[]', 'custom', 1, 1, 2)",
          [project],
        );
      }
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-1', 'mcp-partial', 'search', 'allow', 3)",
      );
      await legacy.close();

      upgraded = new SqliteStateStore({ path });
      stores.push(upgraded);
      await upgraded.start();
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_global_tool_grants WHERE connector_id = 'mcp-partial' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "ask" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_project_tool_grants WHERE project_id = 'project-1' AND connector_id = 'mcp-partial' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_project_tool_grants WHERE project_id = 'project-2' AND connector_id = 'mcp-partial' AND tool_name = 'search'",
        ),
      ).toBeNull();
      const conflict = await upgraded.get<{ project_ids_json: string }>(
        "SELECT project_ids_json FROM mcp_scope_migration_conflicts WHERE connector_id = 'mcp-partial' AND conflict_kind = 'tool_grant' AND tool_name = 'search'",
      );
      expect(JSON.parse(conflict!.project_ids_json)).toEqual(
        expect.arrayContaining(["project-1", "project-2"]),
      );
    } finally {
      await upgraded?.close();
      await legacy.close();
    }
  }, 15_000);

  it("moves jobs and session state with a managed workspace rename", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-sqlite-rename-"));
    directories.push(root);
    const source = join(root, "source");
    const destination = join(root, "destination");
    await mkdir(source);
    const state = await store();
    const workspaces = new WorkspaceRepository(state);
    const jobs = new JobRepository(state, workspaces);

    const saved = await jobs.save(completedJob(source));
    const registry = new AgentSessionRegistry(state);
    const prompts = new PromptRequestRepository(
      { deliveryEvidence: async () => new Map() },
      undefined,
      state,
    );
    const steers = new SteerRequestLedger(state);
    const titles = new SessionTitleRepository(state);
    const queue = new SessionQueueRepository(state);
    const session = "session-a";
    const message = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const target = join(source, ".pi-science", "agent-sessions", "session-a.jsonl");
    await registry.markDeleted(source, session, target);
    await prompts.prepare(source, session, message, "prompt");
    await steers.claim(source, session, message, "steer");
    await titles.setTitle(source, session, "old title");
    await queue.enqueue(source, session, { id: message, text: "queued" });
    const sourceLocation = (await workspaces.getByPath(source))!;
    const projectId = sourceLocation.project_id;
    await rename(source, destination);
    const canonicalDestination = await realpath(destination);
    await workspaces.moveLocation(projectId, sourceLocation.path, canonicalDestination, true);

    expect(await jobs.list(destination, 10)).toEqual([
      expect.objectContaining({ job_id: saved.job_id, cwd: canonicalDestination }),
    ]);

    expect(await registry.get(destination, session)).toMatchObject({
      state: "deleted",
      target: join(canonicalDestination, ".pi-science", "agent-sessions", "session-a.jsonl"),
    });
    expect(await prompts.getStatus(destination, session, message)).toMatchObject({
      status: "pending",
    });
    expect(await steers.status(destination, session, message)).toMatchObject({ status: "pending" });
    expect(await titles.getTitleEntry(destination, session)).toMatchObject({ title: "old title" });
    expect((await queue.read(destination, session)).entries).toMatchObject([{ id: message }]);
    expect(await state.all("PRAGMA foreign_key_check")).toEqual([]);

    await mkdir(source);
    await workspaces.rememberWorkspace(source);
    expect(await jobs.list(source, 10)).toEqual([]);
    expect(await registry.get(source, session)).toBeUndefined();
    expect(await prompts.getStatus(source, session, message)).toBeNull();
    expect(await steers.status(source, session, message)).toBeNull();
    expect(await titles.getTitleEntry(source, session)).toBeNull();
    expect((await queue.read(source, session)).entries).toEqual([]);
  });

  it("keeps jobs isolated when a workspace is copied with the same project manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-sqlite-copy-"));
    directories.push(root);
    const source = join(root, "source");
    const copy = join(root, "copy");
    await mkdir(source);
    await mkdir(join(copy, ".pi-science"), { recursive: true });
    const state = await store();
    const workspaces = new WorkspaceRepository(state);
    const jobs = new JobRepository(state, workspaces);

    const saved = await jobs.save(runningJob(source));
    await copyFile(
      join(source, ".pi-science", "project.json"),
      join(copy, ".pi-science", "project.json"),
    );
    await workspaces.rememberWorkspace(copy);

    expect(await jobs.list(copy, 10)).toEqual([]);
    expect(await jobs.get(copy, saved.job_id)).toBeNull();
    expect(await jobs.cancel(copy, saved.job_id, Date.now())).toBeNull();
    expect((await jobs.get(source, saved.job_id))?.status).toBe("running");
  });
});

it("reports native disk-full and lock errors without committing any failed work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-science-sqlite-write-faults-"));
  directories.push(directory);
  const path = join(directory, "state.sqlite");
  const writer = new SqliteStateStore({ path, queryTimeoutMs: 10_000 });
  stores.push(writer);
  await writer.start();
  await writer.run("INSERT INTO settings VALUES ('fixture', '{}', 1, 'test')");
  const retention = {
    maxBytes: 8_000_000,
    targetBytes: 6_000_000,
    maxRecords: 100,
    maxRecordBytes: 2_100_000,
  };
  const event = { event: "fixture", id: null, data: "{}", created_at: new Date().toISOString() };
  await writer.events(directory, "journal", {
    action: "publish",
    epoch: "epoch",
    allocate: true,
    event,
    retention,
  });
  const [page] = await writer.readAfterWrites<{ page_count: number }>("PRAGMA page_count", []);
  await writer.readAfterWrites(`PRAGMA max_page_count = ${page!.page_count}`, []);
  await expect(
    writer.batch([
      { sql: "UPDATE settings SET revision = 2 WHERE key = 'fixture'" },
      {
        sql: "INSERT INTO settings VALUES ('large', ?, 1, 'test')",
        params: [JSON.stringify({ text: "x".repeat(2_000_000) })],
      },
    ]),
  ).rejects.toMatchObject({ code: "SQLITE_FULL" });
  expect(await writer.get("SELECT revision FROM settings WHERE key = 'fixture'")).toEqual({
    revision: 1,
  });

  const oversized = "x".repeat(1_000_000);
  await expect(
    writer.core(directory, {
      action: "create",
      sessionId: "uncommitted",
      ownership: { purpose: "conversation" },
      creationReceipt: {
        keyHash: "a".repeat(64),
        initialization: {
          config: { skills: [oversized], extensions: [] },
          approval: { mode: "auto" },
        },
      },
    }),
  ).rejects.toMatchObject({ code: "SQLITE_FULL" });
  expect(
    await writer.get("SELECT 1 FROM core_sessions WHERE session_id = 'uncommitted'"),
  ).toBeNull();
  expect(
    await writer.get("SELECT 1 FROM session_registry WHERE session_id = 'uncommitted'"),
  ).toBeNull();
  expect(await writer.all("SELECT * FROM session_create_receipts")).toEqual([]);

  await expect(
    writer.events(directory, "journal", {
      action: "publish",
      epoch: "epoch",
      allocate: true,
      retention,
      event: { ...event, data: JSON.stringify({ text: oversized }) },
    }),
  ).rejects.toMatchObject({ code: "SQLITE_FULL" });
  expect(await writer.events(directory, "journal", { action: "latest" })).toBe("epoch:1");
  expect(await writer.get("SELECT COUNT(*) AS count FROM session_events")).toEqual({ count: 1 });

  const lock = new DatabaseSync(path);
  try {
    lock.exec("BEGIN IMMEDIATE");
    await expect(writer.run("UPDATE settings SET revision = 3")).rejects.toMatchObject({
      code: "SQLITE_BUSY",
    });
  } finally {
    lock.close();
  }
  expect(await writer.get("SELECT revision FROM settings WHERE key = 'fixture'")).toEqual({
    revision: 1,
  });
  expect(await writer.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
  expect(await writer.all("PRAGMA foreign_key_check")).toEqual([]);
}, 20_000);
