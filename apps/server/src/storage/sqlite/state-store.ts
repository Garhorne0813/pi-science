import { readsEventJournal, type EventCommand } from "./event-journal-command.js";
import { isCoreMutation, type CoreCommand } from "./core-session-command.js";
import type { QueueCommand } from "../../modules/session/session-queue-command.js";
import { parseMemoryCommand } from "../../modules/memory/commands.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import {
  errorFromWorker,
  classifySqliteError,
  SqliteAdmissionError,
  SqliteStateError,
} from "./errors.js";
import { loadMigrations, validateMigrations } from "./migrations.js";
import type {
  Migration,
  SqlRunResult,
  SqlStatement,
  SqlValue,
  SqliteRequest,
  SqliteRequestInput,
  SqliteWorkerMessage,
} from "./protocol.js";

export interface SqliteStateStoreOptions {
  path: string;
  migrations?: Migration[];
  queryTimeoutMs?: number;
  migrationTimeoutMs?: number;
  workerPath?: URL | string;
  separateReader?: boolean;
  /** Independent budgets for each worker connection, measured before dispatch. */
  admission?: Partial<SqliteAdmissionLimits>;
  /** Optional successful request timings for measurements. Excludes SQL and payload data. */
  onRequestTiming?: (sample: SqliteRequestTiming) => void;
  logger?: (
    level: "debug" | "warn" | "error",
    message: string,
    details?: Record<string, unknown>,
  ) => void;
}

export interface SqliteAdmissionLimits {
  maxPendingRequests: number;
  maxPendingBytes: number;
  maxRequestBytes: number;
}

export interface SqliteRequestTiming {
  lane: "writer" | "reader";
  type: SqliteRequest["type"];
  requestBytes: number;
  admissionMs: number;
  /** Includes dispatch IPC and the queue before the worker begins processing. */
  dispatchAndQueueMs: number;
  /** Includes SQLite execution and any commit. */
  workerMs: number;
  responseMs: number;
}

interface SqliteQueueDiagnostics {
  pending_requests: number;
  pending_bytes: number;
  oldest_request_ms: number | null;
  rejected_requests: number;
}

export interface SqliteDiagnostics {
  status: "starting" | "ready" | "failed" | "closing" | "closed";
  schema_version: number | null;
  journal_mode: string | null;
  pending_requests: number;
  writer: SqliteQueueDiagnostics;
  serialized_admission: {
    pending_requests: number;
    pending_bytes: number;
    rejected_requests: number;
  };
  reader?: SqliteQueueDiagnostics;
  error?: string;
  error_code?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
  type: SqliteRequest["type"];
  bytes: number;
  admittedAt: number;
  requestStartedAt: number;
}

const DEFAULT_ADMISSION_LIMITS: SqliteAdmissionLimits = {
  maxPendingRequests: 256,
  maxPendingBytes: 64 * 1024 * 1024,
  maxRequestBytes: 16 * 1024 * 1024,
};

const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
const DEFAULT_MIGRATION_TIMEOUT_MS = 5 * 60_000;

export class SqliteStateStore {
  private readonly admission: SqliteAdmissionLimits;
  private readonly queryTimeoutMs: number;
  private readonly migrationTimeoutMs: number;
  private readonly logger?: SqliteStateStoreOptions["logger"];
  private readonly migrations?: Migration[];
  private readonly workerPath?: URL | string;
  private worker?: Worker;
  private reader?: SqliteStateStore;
  private notifyFailure?: (failure: SqliteStateError) => void;
  private failedWorkerExit?: Promise<number>;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private pendingBytes = 0;
  private rejectedRequests = 0;
  private readonly keyedOperations = new Map<string, Promise<void>>();
  private serializedCount = 0;
  private serializedBytes = 0;
  private serializedRejected = 0;
  private state: SqliteDiagnostics["status"] = "closed";
  private schemaVersion: number | null = null;
  private journalMode: string | null = null;
  private failure?: SqliteStateError;
  private startPromise?: Promise<void>;
  private closePromise?: Promise<void>;

  constructor(
    private readonly options: SqliteStateStoreOptions,
    private readonly readOnly = false,
  ) {
    this.admission = { ...DEFAULT_ADMISSION_LIMITS, ...options.admission };
    for (const [name, value] of Object.entries(this.admission)) {
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new TypeError(`Invalid SQLite admission limit: ${name}`);
    }
    this.queryTimeoutMs = Math.max(1, options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS);
    this.migrationTimeoutMs = Math.max(
      1,
      options.migrationTimeoutMs ?? DEFAULT_MIGRATION_TIMEOUT_MS,
    );
    this.logger = options.logger;
    this.migrations = options.migrations;
    this.workerPath = options.workerPath;
  }

  get databasePath(): string {
    return this.options.path;
  }

  async start(): Promise<void> {
    if (this.closePromise) await this.closePromise;
    if (this.state === "ready") return;
    if (this.startPromise) return this.startPromise;
    if (this.state === "failed") throw this.failure;
    this.startPromise = this.startWorker().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  /** Await the write acknowledgement before issuing a dependent read. Disk readers
   * have their own queue and snapshot. Use a writer command for transaction-local reads. */
  async get<T>(sql: string, params: SqlValue[] = []): Promise<T | null> {
    return this.queryExecutor().request<T | null>({ type: "get", sql, params });
  }

  /** Uses the same acknowledgement and snapshot contract as get(). */
  async all<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    return this.queryExecutor().request<T[]>({ type: "all", sql, params });
  }

  /** Orders reconciliation behind accepted writes, or reads after the failed writer has exited. */
  async readAfterWrites<T>(sql: string, params: SqlValue[]): Promise<T[]> {
    if (this.state === "ready") return this.request<T[]>({ type: "all", sql, params });
    if (this.state === "failed" && this.failedWorkerExit && this.reader) {
      await this.failedWorkerExit;
      return this.reader.all<T>(sql, params);
    }
    throw (
      this.failure ??
      new SqliteStateError("SQLite writer outcome is unavailable", "SQLITE_NOT_READY")
    );
  }

  async run(sql: string, params: SqlValue[] = []): Promise<SqlRunResult> {
    return this.request<SqlRunResult>({ type: "run", sql, params });
  }

  async batch(statements: SqlStatement[]): Promise<SqlRunResult[]> {
    return this.request<SqlRunResult[]>({ type: "batch", statements });
  }

  async events<T>(workspace: string, sessionId: string, command: EventCommand): Promise<T> {
    const executor = readsEventJournal(command) ? this.queryExecutor() : this;
    return executor.request<T>({ type: "events", workspace, sessionId, command });
  }

  async core<T>(workspace: string, command: CoreCommand): Promise<T> {
    // A fenced mutable handle must observe every write already sent to the writer.
    const executor =
      command.action === "metadataAfterWrites" || isCoreMutation(command)
        ? this
        : this.queryExecutor();
    return executor.request<T>({ type: "core", workspace, command });
  }

  async queue<T>(command: QueueCommand): Promise<T> {
    return this.request<T>({ type: "queue", command });
  }

  async memory<T = unknown>(command: unknown): Promise<T> {
    await this.start();
    return this.request<T>({ type: "memory", command: parseMemoryCommand(command) });
  }

  /** A consistent SQLite snapshot, including committed WAL content. Destination must not exist. */
  async backup(path: string): Promise<void> {
    await this.start();
    return this.request<void>({ type: "backup", path });
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (!this.worker && !this.failedWorkerExit && !this.reader) {
      this.state = "closed";
      return;
    }
    const startup = this.startPromise;
    const shutdown = startup
      ? startup.then(
          () => this.closeWorker(),
          () => this.closeWorker(),
        )
      : this.closeWorker();
    this.closePromise = shutdown.finally(() => {
      this.closePromise = undefined;
    });
    return this.closePromise;
  }

  /** A fault can reject a request before SQLite has stopped executing it. */
  async waitForFailedWorkerExit(): Promise<void> {
    await this.failedWorkerExit;
  }

  diagnostics(): SqliteDiagnostics {
    return {
      status: this.state,
      schema_version: this.schemaVersion,
      journal_mode: this.journalMode,
      pending_requests: this.pending.size + (this.reader?.pending.size ?? 0),
      writer: this.queueDiagnostics(),
      serialized_admission: {
        pending_requests: this.serializedCount,
        pending_bytes: this.serializedBytes,
        rejected_requests: this.serializedRejected,
      },
      ...(this.reader ? { reader: this.reader.queueDiagnostics() } : {}),
      ...(this.failure ? { error: this.failure.message, error_code: this.failure.code } : {}),
    };
  }

  private queueDiagnostics(): SqliteQueueDiagnostics {
    const oldest = this.pending.values().next().value;
    return {
      pending_requests: this.pending.size,
      pending_bytes: this.pendingBytes,
      oldest_request_ms: oldest ? Math.round(performance.now() - oldest.admittedAt) : null,
      rejected_requests: this.rejectedRequests,
    };
  }

  /** Reserve space before retaining work in a serialized Server-side handoff. */
  async serializedBounded<T>(
    key: string,
    payload: unknown,
    operation: () => Promise<T>,
  ): Promise<T> {
    let bytes: number;
    try {
      bytes = this.admit(this.serializedCount, this.serializedBytes, payload);
    } catch (error) {
      if (error instanceof SqliteAdmissionError) this.serializedRejected++;
      throw error;
    }
    this.serializedCount++;
    this.serializedBytes += bytes;
    try {
      return await this.serialized(key, operation);
    } finally {
      this.serializedCount--;
      this.serializedBytes -= bytes;
    }
  }

  private admit(count: number, pendingBytes: number, payload: unknown): number {
    const { maxPendingRequests, maxPendingBytes, maxRequestBytes } = this.admission;
    if (count >= maxPendingRequests) throw new SqliteAdmissionError("SQLITE_OVERLOADED");
    // Include bound binary arguments and batch envelopes in the encoded payload size.
    const bytes = serialize(payload).byteLength;
    if (bytes > Math.min(maxRequestBytes, maxPendingBytes))
      throw new SqliteAdmissionError("SQLITE_REQUEST_TOO_LARGE");
    if (bytes + pendingBytes > maxPendingBytes) throw new SqliteAdmissionError("SQLITE_OVERLOADED");
    return bytes;
  }

  /** Serializes an app-owned domain critical section without holding a SQLite
   * transaction across asynchronous application work. Repositories sharing
   * this store therefore share the same lock namespace. */
  async serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.keyedOperations.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const pending = previous.catch(() => undefined).then(() => gate);
    this.keyedOperations.set(key, pending);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.keyedOperations.get(key) === pending) this.keyedOperations.delete(key);
    }
  }

  /** Terminates the worker so failure and readiness recovery can be exercised. */
  async crashForTest(role: "writer" | "reader" = "writer"): Promise<void> {
    if (process.env.NODE_ENV !== "test") throw new Error("crashForTest is only available in tests");
    const worker = role === "reader" ? this.reader?.worker : this.worker;
    if (!worker) throw new Error(`SQLite ${role} is not running`);
    await worker.terminate();
  }

  private queryExecutor(): SqliteStateStore {
    return this.state === "ready" ? (this.reader ?? this) : this;
  }

  private async startWorker(): Promise<void> {
    this.state = "starting";
    this.failure = undefined;
    const worker = new Worker(this.resolveWorkerPath(), {
      workerData: { databasePath: this.options.path, readOnly: this.readOnly },
      execArgv: this.workerExecArgv(),
    });
    this.worker = worker;
    worker.on("message", (message: SqliteWorkerMessage) => this.handleMessage(message));
    worker.on("error", (error) => {
      if (this.worker === worker) this.handleWorkerFailure(error);
    });
    worker.on("exit", (code) => {
      if (this.worker !== worker || this.state === "closing" || this.state === "closed") return;
      if (code !== 0 || this.state === "ready" || this.state === "starting")
        this.handleWorkerFailure(new Error(`SQLite worker exited with code ${code}`));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onReady = (message: SqliteWorkerMessage) => {
          if (message.type !== "ready") return;
          cleanup();
          this.journalMode = message.journalMode;
          resolve();
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onExit = (code: number) =>
          onError(new Error(`SQLite worker exited with code ${code} before readiness`));
        const timer = setTimeout(
          () => onError(new SqliteStateError("SQLite worker startup timed out", "SQLITE_TIMEOUT")),
          this.migrationTimeoutMs,
        );
        const cleanup = () => {
          clearTimeout(timer);
          worker.off("message", onReady);
          worker.off("error", onError);
          worker.off("exit", onExit);
        };
        worker.on("message", onReady);
        worker.on("error", onError);
        worker.on("exit", onExit);
      });

      if (this.options.path !== ":memory:" && this.journalMode !== "wal") {
        throw new SqliteStateError("SQLite disk database requires WAL", "SQLITE_NOT_READY");
      }
      if (this.readOnly) {
        this.state = "ready";
        return;
      }
      const migrations = this.migrations ?? (await loadMigrations());
      validateMigrations(migrations);
      const result = await this.request<{ schemaVersion: number; journalMode: string }>(
        { type: "migrate", migrations },
        this.migrationTimeoutMs,
      );
      this.schemaVersion = result.schemaVersion;
      this.journalMode = result.journalMode;
      if (this.options.separateReader && this.options.path !== ":memory:") {
        const reader = new SqliteStateStore({ ...this.options, logger: undefined }, true);
        reader.notifyFailure = (failure) => {
          if (this.reader === reader) {
            this.handleWorkerFailure(
              new SqliteStateError(
                `SQLite reader failed: ${failure.message}`,
                failure.code,
                failure,
              ),
            );
          }
        };
        this.reader = reader;
        await reader.start();
      }
      if (this.worker !== worker)
        throw (
          this.failure ??
          new SqliteStateError("SQLite writer exited during startup", "SQLITE_WORKER")
        );
      this.state = "ready";
    } catch (error) {
      const wrapped =
        error instanceof SqliteStateError
          ? error
          : new SqliteStateError(String(error), "SQLITE_MIGRATION", error);
      this.handleWorkerFailure(wrapped);
      await this.reader?.close();
      this.reader = undefined;
      throw wrapped;
    }
  }

  private async closeWorker(): Promise<void> {
    const reader = this.reader;
    this.state = "closing";
    // Once shutdown starts, accepted requests drain in FIFO order. The lifecycle
    // requests carry the deadlines so a statement cannot time out independently
    // and then execute while the worker is still draining.
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    let shutdownError: SqliteStateError | undefined;
    try {
      await reader?.close();
      if (this.worker) {
        if (!this.readOnly) await this.request({ type: "checkpoint" });
        await this.request({ type: "close" });
      }
    } catch (error) {
      shutdownError =
        error instanceof SqliteStateError
          ? error
          : new SqliteStateError(String(error), classifySqliteError(error), error);
      this.logger?.("warn", "SQLite worker close failed", { error: String(error) });
    } finally {
      const worker = this.worker;
      this.worker = undefined;
      this.reader = undefined;
      const unacknowledged = [...this.pending.values()];
      this.pending.clear();
      this.pendingBytes = 0;
      try {
        if (worker) await worker.terminate();
        await this.failedWorkerExit;
      } finally {
        this.failedWorkerExit = undefined;
        this.state = "closed";
        for (const pending of unacknowledged) {
          clearTimeout(pending.timer);
          const mutates =
            pending.type === "run" ||
            pending.type === "batch" ||
            pending.type === "memory" ||
            pending.type === "queue" ||
            pending.type === "core" ||
            pending.type === "events" ||
            pending.type === "backup";
          pending.reject(
            new SqliteStateError(
              `SQLite ${pending.type} was not acknowledged before shutdown${mutates ? "; outcome unknown" : ""}`,
              shutdownError?.code ?? "SQLITE_CLOSED",
              shutdownError,
            ),
          );
        }
      }
    }
  }

  private request<T>(request: SqliteRequestInput, timeoutMs = this.queryTimeoutMs): Promise<T> {
    const lifecycleRequest = request.type === "checkpoint" || request.type === "close";
    const acceptsRequest =
      this.state === "ready" ||
      (this.state === "starting" && request.type === "migrate") ||
      (this.state === "closing" && lifecycleRequest);
    if (!this.worker || !acceptsRequest) {
      return Promise.reject(
        this.failure ??
          new SqliteStateError(
            "SQLite state store is not ready",
            this.state === "closed" || this.state === "closing"
              ? "SQLITE_CLOSED"
              : "SQLITE_NOT_READY",
          ),
      );
    }
    const id = this.nextRequestId++;
    const requestStartedAt = performance.now();
    const message: SqliteRequest = {
      ...request,
      id,
      ...(this.options.onRequestTiming ? { measureTiming: true } : {}),
    };
    return new Promise<T>((resolve, reject) => {
      // Migration and shutdown are lifecycle requests. Their separate deadlines
      // and state checks let them complete even when the business queue is full.
      let bytes = 0;
      if (!lifecycleRequest && request.type !== "migrate") {
        try {
          bytes = this.admit(this.pending.size, this.pendingBytes, message);
        } catch (error) {
          if (error instanceof SqliteAdmissionError) this.rejectedRequests++;
          reject(error);
          return;
        }
      }
      const timer = setTimeout(() => {
        const error = new SqliteStateError(
          `SQLite ${request.type} request timed out after ${timeoutMs}ms`,
          "SQLITE_TIMEOUT",
        );
        if (this.state === "closing") {
          this.takePending(id);
          reject(error);
        } else this.handleWorkerFailure(error);
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        type: request.type,
        bytes,
        admittedAt: performance.now(),
        requestStartedAt,
      });
      this.pendingBytes += bytes;
      try {
        this.worker!.postMessage(message);
      } catch (error) {
        this.takePending(id);
        reject(error);
      }
    });
  }

  private handleMessage(message: SqliteWorkerMessage): void {
    if (message.type === "ready") {
      this.journalMode = message.journalMode;
      return;
    }
    const pending = this.takePending(message.id);
    if (!pending) return;
    if (!message.ok) {
      pending.reject(errorFromWorker(message.error));
      return;
    }
    pending.resolve(message.value);
    if (message.timing && this.options.onRequestTiming) {
      const { startedAt, processingMs } = message.timing;
      try {
        this.options.onRequestTiming({
          lane: this.readOnly ? "reader" : "writer",
          type: pending.type,
          requestBytes: pending.bytes,
          admissionMs: pending.admittedAt - pending.requestStartedAt,
          dispatchAndQueueMs: Math.max(0, startedAt - pending.admittedAt),
          workerMs: processingMs,
          responseMs: Math.max(0, performance.now() - startedAt - processingMs),
        });
      } catch {
        // Measurement must not interfere with request completion.
      }
    }
  }

  private takePending(id: number): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.pendingBytes -= pending.bytes;
    clearTimeout(pending.timer);
    return pending;
  }

  private handleWorkerFailure(error: unknown): void {
    if (this.state === "closed" || this.state === "closing" || this.state === "failed") return;
    const classified =
      error instanceof SqliteStateError
        ? error
        : new SqliteStateError(String(error), classifySqliteError(error), error);
    this.failure = classified;
    this.state = "failed";
    this.logger?.("error", "SQLite worker failed", {
      code: classified.code,
      error: classified.message,
    });
    const worker = this.worker;
    this.worker = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(classified);
    }
    this.pending.clear();
    this.pendingBytes = 0;
    // A failed migration can leave the worker holding the database on Windows.
    // Keep its exit promise so close() can wait before the caller removes it.
    if (worker) this.failedWorkerExit = worker.terminate();
    this.notifyFailure?.(classified);
  }

  private resolveWorkerPath(): URL | string {
    if (this.workerPath) return this.workerPath;
    const compiled = new URL("./sqlite-worker.js", import.meta.url);
    if (existsSync(fileURLToPath(compiled))) return compiled;
    return new URL("./sqlite-worker.ts", import.meta.url);
  }

  private isTypeScriptWorker(): boolean {
    const path = this.workerPath ?? this.resolveWorkerPath();
    return String(path).endsWith(".ts");
  }

  private workerExecArgv(): string[] {
    const args: string[] = [];
    for (let index = 0; index < process.execArgv.length; index += 1) {
      const value = process.execArgv[index]!;
      if (value === "--input-type") {
        index += 1;
        continue;
      }
      if (value.startsWith("--input-type=")) continue;
      args.push(value);
    }
    if (this.isTypeScriptWorker()) args.push("--import", import.meta.resolve("tsx/esm"));
    return args;
  }
}

/** A worker-backed `:memory:` store for repository tests. */
export class InMemorySqliteStateStore extends SqliteStateStore {
  constructor(options: Omit<SqliteStateStoreOptions, "path"> = {}) {
    super({ ...options, path: ":memory:" });
  }
}
