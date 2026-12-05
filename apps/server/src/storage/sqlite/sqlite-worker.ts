import { classifySqliteError } from "./errors.js";
import { executeEventJournal } from "./event-journal-transaction.js";
import { executeQueue } from "./session-queue-transaction.js";
import { ApplicationError } from "../../modules/application-error.js";
import { executeMemory } from "../../memory/repository.js";
import {
  executionMatchesSearch,
  parseExecutionRecord,
} from "../../runtime/executions/execution-search.js";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type {
  Migration,
  SqlStatement,
  SqliteErrorResponse,
  SqliteRequest,
  SqliteResponse,
} from "./protocol.js";

if (!parentPort) throw new Error("SQLite worker requires a parent port");
const port = parentPort;

const databasePath = String(
  (workerData as { databasePath?: unknown } | undefined)?.databasePath ?? "",
);
if (!databasePath) throw new Error("SQLite worker database path is missing");

const readOnly = workerData.readOnly === true;
const database = new DatabaseSync(databasePath, {
  readOnly,
  timeout: 5_000,
  allowExtension: false,
});
// Match JSONL behavior for Unicode search and imported timestamp formats.
database.function("execution_timestamp", { deterministic: true }, (value) => {
  const timestamp = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
});
database.function("execution_matches_search", { deterministic: true }, (json, needle) => {
  if (typeof json !== "string" || typeof needle !== "string") return 0;
  const record = parseExecutionRecord(json);
  return record && executionMatchesSearch(record, needle) ? 1 : 0;
});
database.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;");
if (readOnly) database.exec("PRAGMA query_only = ON");
else database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
const journalMode = String(
  (database.prepare("PRAGMA journal_mode").get() as { journal_mode?: unknown } | undefined)
    ?.journal_mode ?? "unknown",
).toLowerCase();
port.postMessage({ type: "ready", journalMode });

let closing = false;
let coreExecutor: typeof import("./core-session-transaction.js").executeCore | undefined;
let coreLoading: Promise<void> | undefined;

port.on("message", (request: SqliteRequest) => {
  if (request.type === "core" && !coreExecutor && !coreLoading) {
    // Core's SDK is only needed on connections servicing Core traffic.
    // Admit subsequent requests behind the same promise to preserve FIFO.
    coreLoading = import("./core-session-transaction.js")
      .then(({ executeCore }) => {
        coreExecutor = executeCore;
      })
      .finally(() => {
        coreLoading = undefined;
      });
  }
  if (coreLoading) {
    void coreLoading.then(
      () => handleRequest(request),
      (error: unknown) => respondError(request.id, error),
    );
    return;
  }
  handleRequest(request);
});

function handleRequest(request: SqliteRequest) {
  if (closing && request.type !== "close") {
    respondError(request.id, new Error("SQLite worker is closing"), "SQLITE_CLOSED");
    return;
  }
  const startedAt = request.measureTiming ? performance.now() : undefined;
  const reply = (value: unknown) => respond(request.id, value, startedAt);
  try {
    switch (request.type) {
      case "events":
        reply(executeEventJournal(database, request.workspace, request.sessionId, request.command));
        break;
      case "core":
        if (!coreExecutor) throw new Error("Core storage executor is unavailable");
        reply(coreExecutor(database, request.workspace, request.command));
        break;
      case "queue":
        reply(executeQueue(database, request.command));
        break;
      case "memory":
        reply(executeMemory(database, request.command));
        break;
      case "get": {
        const value = database.prepare(request.sql).get(...request.params);
        reply(value ?? null);
        break;
      }
      case "all":
        reply(database.prepare(request.sql).all(...request.params));
        break;
      case "run":
        reply(database.prepare(request.sql).run(...request.params));
        break;
      case "batch":
        reply(runBatch(request.statements));
        break;
      case "migrate":
        reply(runMigrations(request.migrations));
        break;
      case "backup":
        database.prepare("VACUUM INTO ?").run(request.path);
        reply(null);
        break;
      case "checkpoint":
        reply(database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all());
        break;
      case "close":
        closing = true;
        database.close();
        reply(null);
        port.close();
        break;
    }
  } catch (error) {
    respondError(request.id, error);
  }
}

function runBatch(statements: SqlStatement[]) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const results = statements.map((statement) => {
      const result = database.prepare(statement.sql).run(...(statement.params ?? []));
      if (
        statement.expectedChanges !== undefined &&
        Number(result.changes) !== statement.expectedChanges
      )
        throw new Error("SQLite batch row count did not match the expected state");
      return result;
    });
    database.exec("COMMIT");
    return results;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      /* preserve the original failure */
    }
    throw error;
  }
}

function runMigrations(migrations: Migration[]) {
  database.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT",
  );
  const applied = database
    .prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version")
    .all() as Array<{ version: number; name: string; checksum: string }>;
  for (const row of applied) {
    const migration = migrations.find((item) => item.version === row.version);
    if (!migration || migration.name !== row.name || migration.checksum !== row.checksum) {
      throw new Error(`SQLite migration checksum mismatch at version ${row.version} (${row.name})`);
    }
  }
  const latestApplied = applied.at(-1)?.version ?? 0;
  const latestSupported = migrations.at(-1)?.version ?? 0;
  if (latestApplied > latestSupported)
    throw new Error(
      `SQLite database schema version ${latestApplied} is newer than supported version ${latestSupported}`,
    );
  const pending = migrations.filter(
    (migration) => !applied.some((row) => row.version === migration.version),
  );
  const readApplied = database.prepare(
    "SELECT name, checksum FROM schema_migrations WHERE version = ?",
  );
  for (const migration of pending) {
    database.exec("BEGIN IMMEDIATE");
    try {
      // A second process may have applied this migration while we waited for the lock.
      const existing = readApplied.get(migration.version) as
        | { name: string; checksum: string }
        | undefined;
      if (existing) {
        if (existing.name !== migration.name || existing.checksum !== migration.checksum) {
          throw new Error(
            `SQLite migration checksum mismatch at version ${migration.version} (${existing.name})`,
          );
        }
      } else {
        database.exec(migration.sql);
        database
          .prepare(
            "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
          )
          .run(migration.version, migration.name, migration.checksum, Date.now());
      }
      database.exec("COMMIT");
    } catch (error) {
      try {
        database.exec("ROLLBACK");
      } catch {
        /* preserve the original failure */
      }
      throw error;
    }
  }
  return { schemaVersion: migrations.at(-1)?.version ?? latestApplied, journalMode };
}

function respond(id: number, value: unknown, startedAt?: number): void {
  const message: SqliteResponse = {
    type: "response",
    id,
    ok: true,
    value,
    ...(startedAt === undefined
      ? {}
      : { timing: { startedAt, processingMs: performance.now() - startedAt } }),
  };
  port.postMessage(message);
}

function respondError(id: number, error: unknown, forcedCode?: string): void {
  const value = error as {
    name?: unknown;
    message?: unknown;
    stack?: unknown;
    code?: unknown;
    statusCode?: number;
  };
  const workerCode = typeof value?.code === "string" ? value.code : undefined;
  const sqliteCode = workerCode === "ERR_SQLITE_ERROR" ? classifySqliteError(error) : undefined;
  const code =
    forcedCode ?? (sqliteCode && sqliteCode !== "SQLITE_UNKNOWN" ? sqliteCode : workerCode);
  const message: SqliteErrorResponse = {
    type: "response",
    id,
    ok: false,
    error: {
      name: typeof value?.name === "string" ? value.name : "SqliteWorkerError",
      message: typeof value?.message === "string" ? value.message : String(error),
      ...(error instanceof ApplicationError
        ? { kind: error.kind, details: error.details }
        : value.name === "ZodError"
          ? { kind: "invalid_input" as const }
          : {}),
      ...(code ? { code } : {}),
      ...(typeof value?.stack === "string" ? { stack: value.stack } : {}),
    },
  };
  port.postMessage(message);
}
