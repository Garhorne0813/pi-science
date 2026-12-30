import { createHash, randomUUID } from "node:crypto";
import {
  EXECUTION_ERROR_STATUSES,
  executionEventSchema,
  executionRecordSchema,
  type ExecutionArtifactRef,
  type ExecutionCorrelation,
  type ExecutionEvent,
  type ExecutionEventType,
  type ExecutionFileEvidence,
  type ExecutionKind,
  type ExecutionRecord,
  type ExecutionStatus,
  type ExecutionSurface,
} from "@pi-science/contracts";
import { configPath } from "../../storage/persistence.js";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import { emitExecutionEvent } from "./execution-events.js";
import { workspaceIdentity } from "../agent/workspace-session-identity.js";
import { parseExecutionRecord } from "./execution-search.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import type { SqlStatement } from "../../storage/sqlite/protocol.js";

export const WORKSPACE_FILE_MUTATION_PRODUCER = "workspace-file-mutation";

const TERMINAL_STATUSES = new Set<ExecutionStatus>([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
  "lost",
]);

export interface StartExecutionInput {
  execution_id?: string;
  kind: ExecutionKind;
  surface: ExecutionSurface;
  producer: string;
  created_at?: string;
  correlation?: ExecutionCorrelation;
  request?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
  files?: Partial<{ read: ExecutionFileEvidence[]; written: ExecutionFileEvidence[] }>;
  artifacts?: ExecutionArtifactRef[];
}

export interface FinishExecutionInput {
  /** A durable Job may repair a failed admission/projection attempt. Other
   * producers retain first-terminal-wins semantics. Verified again under lock. */
  authoritative_job_id?: string;
  status: Exclude<ExecutionStatus, "pending" | "running">;
  producer: string;
  ended_at?: string;
  result?: Record<string, unknown>;
  files?: Partial<{ read: ExecutionFileEvidence[]; written: ExecutionFileEvidence[] }>;
  artifacts?: ExecutionArtifactRef[];
  usage?: Record<string, unknown>;
}

export function executionIdFor(...parts: string[]): string {
  return `exec_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;
}

export interface ExecutionQuery {
  limit?: number;
  offset?: number;
  session_id?: string;
  operation_id?: string;
  /** Only executions that had finished before this timestamp. */
  ended_before?: string;
  search?: string;
  only_errors?: boolean;
  background?: boolean;
}

const backgroundExecutions = `(
  (json_extract(record_json, '$.kind') = 'job' AND json_extract(record_json, '$.request.tool') = 'bash')
  OR (json_extract(record_json, '$.kind') = 'tool' AND json_extract(record_json, '$.request.tool') = 'notebook_run'
      AND json_extract(record_json, '$.request.background') = 1)
)`;

// A positive foreground wait can expire without the worker sending a detach
// request. A result that finished before its deadline still belongs to the
// foreground caller; a result actually received there is acknowledged explicitly.
const expiredForegroundWait = `(
  json_extract(record_json, '$.request.completion_notification') IS NULL
  AND json_extract(record_json, '$.request.foreground_wait_until') > 0
  AND json_extract(record_json, '$.request.foreground_wait_until') <= ?
  AND (
    json_extract(record_json, '$.status') IN ('pending', 'running')
    OR round(unixepoch(json_extract(record_json, '$.ended_at'), 'subsec') * 1000)
      >= json_extract(record_json, '$.request.foreground_wait_until')
  )
)`;

export class ExecutionRepository {
  constructor(private readonly store?: SqliteStateStore) {}

  // App and Worker callers share their managed store. Standalone callers open
  // the same durable database for the duration of the operation.
  private async withStore<T>(operation: (store: SqliteStateStore) => Promise<T>): Promise<T> {
    if (this.store) return operation(this.store);
    const store = new SqliteStateStore({ path: configPath("state.sqlite") });
    try {
      await store.start();
      return await operation(store);
    } finally {
      await store.close();
    }
  }

  async list(cwd: string, options: ExecutionQuery = {}): Promise<ExecutionRecord[]> {
    return (await this.query(cwd, options)).executions;
  }

  async query(cwd: string, options: ExecutionQuery = {}) {
    const limit = Number.isFinite(options.limit)
      ? Math.min(1_000, Math.max(1, Math.floor(options.limit!)))
      : 100;
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;
    return this.withStore((store) => this.queryPage(store, cwd, options, limit, offset));
  }

  private async queryPage(
    store: SqliteStateStore,
    cwd: string,
    options: ExecutionQuery,
    limit: number,
    offset: number,
  ) {
    const { session_id, operation_id, ended_before, only_errors, background } = options;
    const needle = options.search?.trim().toLocaleLowerCase() || null;
    const filtered = Boolean(needle || only_errors);
    const errorStatuses = EXECUTION_ERROR_STATUSES.map((status) => `'${status}'`).join(", ");
    // Materialize matching IDs once when both the count and the page need them.
    const row = await store.get<{
      page: string;
      status_counts: string;
      total: number;
      filtered_total: number;
    }>(
      `WITH scope AS NOT MATERIALIZED (
        SELECT execution_id, created_at, record_json, json_extract(record_json, '$.status') AS status
        FROM execution_records
        WHERE workspace_path = ?1
          ${background ? `AND ${backgroundExecutions}` : ""}
          AND json_extract(record_json, '$.producer') IS NOT '${WORKSPACE_FILE_MUTATION_PRODUCER}'
          ${session_id ? "AND json_extract(record_json, '$.correlation.session_id') = ?5" : ""}
          ${operation_id ? `AND json_extract(record_json, '$.correlation.operation_id') = ?${session_id ? 6 : 5}` : ""}
          ${ended_before ? `AND julianday(json_extract(record_json, '$.ended_at')) < julianday(?${5 + Number(Boolean(session_id)) + Number(Boolean(operation_id))})` : ""}
      ), counts AS (
        SELECT status, count(*) AS total FROM scope GROUP BY status
      ), matched AS ${filtered ? "MATERIALIZED" : "NOT MATERIALIZED"} (
        SELECT execution_id, created_at, status FROM scope
        WHERE ${only_errors ? `status IN (${errorStatuses})` : "1"}
          AND CASE WHEN ?4 IS NULL THEN 1 ELSE execution_matches_search(record_json, ?4) END
      ), page AS (
        SELECT execution_id, created_at, status FROM matched
        ORDER BY ${background ? "CASE WHEN status IN ('pending', 'running') THEN 0 ELSE 1 END," : ""} created_at DESC, execution_id ASC LIMIT ?2 OFFSET ?3
      )
      SELECT (
          SELECT json_group_array(r.record_json ORDER BY ${background ? "CASE WHEN p.status IN ('pending', 'running') THEN 0 ELSE 1 END," : ""} p.created_at DESC, p.execution_id ASC)
          FROM page p JOIN execution_records r USING (execution_id)
        ) AS page,
        ${filtered ? "(SELECT count(*) FROM matched)" : "coalesce(sum(total), 0)"} AS filtered_total,
        json_group_object(status, total) AS status_counts,
        coalesce(sum(total), 0) AS total
      FROM counts`,
      [
        workspaceIdentity(cwd),
        limit,
        Math.min(offset, Number.MAX_SAFE_INTEGER),
        needle,
        ...(session_id ? [session_id] : []),
        ...(operation_id ? [operation_id] : []),
        ...(ended_before ? [ended_before] : []),
      ],
    );
    if (!row) throw new Error("Execution page query returned no summary");
    return {
      total: row.total,
      filtered_total: row.filtered_total,
      executions: (JSON.parse(row.page) as string[]).map(parseExecutionRecord).filter(isRecord),
      status_counts: JSON.parse(row.status_counts) as Partial<Record<ExecutionStatus, number>>,
      limit,
      offset,
    };
  }

  async backgroundExecutionIds(cwd: string, sessionId: string): Promise<string[]> {
    return this.withStore(async (store) => {
      const row = await store.get<{ ids: string }>(
        `SELECT json_group_array(execution_id ORDER BY
          CASE WHEN json_extract(record_json, '$.status') IN ('pending', 'running') THEN 0 ELSE 1 END,
          created_at DESC, execution_id ASC) AS ids
         FROM execution_records
         WHERE workspace_path = ? AND json_extract(record_json, '$.correlation.session_id') = ?
           AND ${backgroundExecutions}`,
        [workspaceIdentity(cwd), sessionId],
      );
      return JSON.parse(row?.ids ?? "[]") as string[];
    });
  }

  async executionPageRows(cwd: string, sessionId: string, ids: string[]) {
    return this.withStore(async (store) => {
      const row = await store.get<{ results: string }>(
        `SELECT json_group_array(record_json) AS results
         FROM execution_records
         WHERE workspace_path = ? AND json_extract(record_json, '$.correlation.session_id') = ?
           AND execution_id IN (SELECT value FROM json_each(?))`,
        [workspaceIdentity(cwd), sessionId, JSON.stringify(ids)],
      );
      const records = (JSON.parse(row?.results ?? "[]") as string[])
        .map(parseExecutionRecord)
        .filter(isRecord);
      return new Map(records.map((record) => [record.execution_id, record]));
    });
  }

  /** Workspace snapshots cannot distinguish writes from overlapping processes. */
  async hasOverlappingFileExecution(
    cwd: string,
    executionId: string,
    since: string,
    operationId?: string,
  ): Promise<boolean> {
    // A crashed agent can leave a running Bash record behind. Its host
    // tool deadline still bounds how long it could have written files.
    const oldestUnfinishedBash = Date.parse(since) - 600_000;
    return this.withStore(async (store) => {
      const rows = await store.all<{ pid: number | null; identity: string | null }>(
        `SELECT DISTINCT
           CASE WHEN json_extract(record_json, '$.ended_at') IS NULL
                  AND json_extract(record_json, '$.started_at') < ?3
                  AND (json_extract(record_json, '$.kind') = 'kernel_cell' OR json_extract(record_json, '$.producer') = '${WORKSPACE_FILE_MUTATION_PRODUCER}')
             THEN coalesce(json_extract(record_json, '$.runtime.file_owner.pid'), json_extract(record_json, '$.runtime.gateway_owner.pid')) ELSE NULL END AS pid,
           CASE WHEN json_extract(record_json, '$.ended_at') IS NULL
                  AND json_extract(record_json, '$.started_at') < ?3
                  AND (json_extract(record_json, '$.kind') = 'kernel_cell' OR json_extract(record_json, '$.producer') = '${WORKSPACE_FILE_MUTATION_PRODUCER}')
             THEN coalesce(json_extract(record_json, '$.runtime.file_owner.identity.value'), json_extract(record_json, '$.runtime.gateway_owner.identity.value')) ELSE NULL END AS identity
         FROM execution_records
         WHERE workspace_path = ?1 AND execution_id != ?2
           AND json_extract(record_json, '$.started_at') IS NOT NULL
           AND (?5 IS NULL OR coalesce(json_extract(record_json, '$.correlation.operation_id'), '') != ?5)
           AND (json_extract(record_json, '$.producer') IN ('bash', '${WORKSPACE_FILE_MUTATION_PRODUCER}')
             OR json_extract(record_json, '$.kind') IN ('kernel_cell', 'job'))
           AND (json_extract(record_json, '$.ended_at') >= ?3
             OR (json_extract(record_json, '$.ended_at') IS NULL AND (
               (json_extract(record_json, '$.producer') = 'bash' AND created_at >= ?4)
               OR json_extract(record_json, '$.kind') = 'job'
               OR ((json_extract(record_json, '$.kind') = 'kernel_cell' OR json_extract(record_json, '$.producer') = '${WORKSPACE_FILE_MUTATION_PRODUCER}')
                 AND coalesce(json_extract(record_json, '$.runtime.file_owner.pid'), json_extract(record_json, '$.runtime.gateway_owner.pid')) IS NOT NULL))))`,
        [workspaceIdentity(cwd), executionId, since, oldestUnfinishedBash, operationId ?? null],
      );
      return rows.some(
        ({ pid, identity }) => pid === null || fileExecutionOwnerAlive(pid, identity),
      );
    });
  }

  async get(cwd: string, executionId: string): Promise<ExecutionRecord | null> {
    return this.withStore(async (store) => {
      const record = await this.readRecord(store, cwd, executionId);
      return record?.producer === WORKSPACE_FILE_MUTATION_PRODUCER ? null : record;
    });
  }

  private async readRow(store: SqliteStateStore, cwd: string, executionId: string) {
    return store.get<{ record_json: string }>(
      "SELECT record_json FROM execution_records WHERE execution_id = ? AND workspace_path = ?",
      [executionId, workspaceIdentity(cwd)],
    );
  }

  private async readRecord(store: SqliteStateStore, cwd: string, executionId: string) {
    const row = await this.readRow(store, cwd, executionId);
    return row ? parseExecutionRecord(row.record_json) : null;
  }

  async start(cwd: string, input: StartExecutionInput): Promise<ExecutionRecord> {
    const executionId = input.execution_id ?? `exec_${randomUUID().replaceAll("-", "")}`;
    return this.withStore(async (store) => {
      const record = executionRecordFromStart(cwd, executionId, input);
      const result = await store.run(...statementArgs(executionRecordInsert(record)));
      const saved = await this.readRecord(store, cwd, executionId);
      if (!saved) throw new Error(`Execution start was not persisted: ${executionId}`);
      if (Number(result.changes) > 0 && record.producer !== WORKSPACE_FILE_MUTATION_PRODUCER)
        emitExecutionEvent(cwd, eventFromRecord(record, "execution.started"));
      return saved;
    });
  }

  async pendingBackgroundNotifications(cwd: string, sessionId: string): Promise<ExecutionRecord[]> {
    return this.withStore(async (store) => {
      const rows = await store.all<{ record_json: string }>(
        `SELECT record_json FROM execution_records
         WHERE workspace_path = ? AND ${backgroundExecutions}
           AND json_extract(record_json, '$.correlation.session_id') = ?
           AND (json_extract(record_json, '$.request.completion_notification') = 'pending'
             OR ${expiredForegroundWait})
           AND json_extract(record_json, '$.status') != 'cancelled'
         ORDER BY created_at, execution_id`,
        [workspaceIdentity(cwd), sessionId, Date.now()],
      );
      return rows.map((row) => parseExecutionRecord(row.record_json)).filter(isRecord);
    });
  }

  async acknowledgeBackgroundNotification(
    cwd: string,
    sessionId: string,
    id: string,
  ): Promise<void> {
    await this.withStore((store) =>
      store.run(
        `UPDATE execution_records
       SET record_json = json_set(record_json, '$.request.completion_notification', 'handled'), updated_at = ?
       WHERE execution_id = ? AND workspace_path = ? AND ${backgroundExecutions}
         AND json_extract(record_json, '$.correlation.session_id') = ?
         AND (json_extract(record_json, '$.request.completion_notification') = 'pending'
           OR (json_extract(record_json, '$.request.completion_notification') IS NULL
             AND json_extract(record_json, '$.request.foreground_wait_until') > 0))`,
        [Date.now(), id, workspaceIdentity(cwd), sessionId],
      ),
    );
  }

  async releaseForegroundWait(
    cwd: string,
    id: string,
    sessionId?: string,
  ): Promise<ExecutionRecord | null> {
    return this.withStore((store) =>
      store.serialized(`execution:${id}`, async () => {
        const record = await this.readRecord(store, cwd, id);
        if (
          !record ||
          (sessionId !== undefined && record.correlation.session_id !== sessionId) ||
          !(
            (record.kind === "job" && record.request.tool === "bash") ||
            (record.kind === "tool" &&
              record.request.tool === "notebook_run" &&
              record.request.background === true)
          )
        )
          return null;
        if (record.status !== "pending" && record.status !== "running") return record;
        await store.run(
          `UPDATE execution_records
           SET record_json = json_set(record_json, '$.request.foreground_wait_until', 0,
             '$.request.completion_notification',
             coalesce(json_extract(record_json, '$.request.completion_notification'), 'pending')), updated_at = ?
           WHERE execution_id = ? AND workspace_path = ?
             AND json_extract(record_json, '$.status') IN ('pending', 'running')`,
          [Date.now(), id, record.workspace_id],
        );
        const updated = await this.readRecord(store, cwd, id);
        if (updated) emitExecutionEvent(cwd, eventFromRecord(updated, "execution.reconciled"));
        return updated;
      }),
    );
  }

  async isForegroundWaiting(cwd: string, id: string): Promise<boolean> {
    const until = (await this.get(cwd, id))?.request.foreground_wait_until;
    return typeof until === "number" && until > Date.now();
  }

  async publishBackgroundJobUpdate(
    cwd: string,
    id: string,
    observedPaths?: string[],
  ): Promise<void> {
    await this.withStore((store) =>
      store.serialized(`execution:${id}`, async () => {
        const record = await this.readRecord(store, cwd, id);
        if (!record || record.kind !== "job" || record.request.tool !== "bash") return;
        if (observedPaths?.length) {
          await store.run(
            "UPDATE execution_records SET record_json = json_set(record_json, '$.result.workspace_changes_observed', json(?)) WHERE execution_id = ? AND workspace_path = ?",
            [JSON.stringify(observedPaths), id, record.workspace_id],
          );
          record.result.workspace_changes_observed = observedPaths;
        }
        emitExecutionEvent(
          cwd,
          observedPaths
            ? eventFromRecord(record, "execution.reconciled")
            : eventFromRecord(record, "execution.started"),
        );
      }),
    );
  }

  async updateNotebookRun(
    cwd: string,
    id: string,
    result: Record<string, unknown>,
    files: ExecutionRecord["files"],
    artifacts: ExecutionArtifactRef[],
  ): Promise<void> {
    await this.withStore((store) =>
      store.serialized(`execution:${id}`, async () => {
        const updated = await store.run(
          `UPDATE execution_records SET record_json = json_set(record_json,
            '$.result', json(?), '$.files', json(?), '$.artifacts', json(?)), updated_at = ?
          WHERE execution_id = ? AND workspace_path = ?
            AND json_extract(record_json, '$.status') = 'running'
            AND json_extract(record_json, '$.producer') = 'background-notebook'`,
          [
            JSON.stringify(result),
            JSON.stringify(files),
            JSON.stringify(artifacts),
            Date.now(),
            id,
            workspaceIdentity(cwd),
          ],
        );
        if (Number(updated.changes)) {
          const record = await this.readRecord(store, cwd, id);
          if (record) emitExecutionEvent(cwd, eventFromRecord(record, "execution.reconciled"));
        }
      }),
    );
  }

  async runningNotebookRuns(): Promise<ExecutionRecord[]> {
    return this.withStore(async (store) => {
      const rows = await store.all<{ record_json: string }>(
        `SELECT record_json FROM execution_records
         WHERE json_extract(record_json, '$.producer') = 'background-notebook'
           AND json_extract(record_json, '$.status') = 'running'`,
      );
      return rows.map((row) => parseExecutionRecord(row.record_json)).filter(isRecord);
    });
  }

  async finish(
    cwd: string,
    executionId: string,
    input: FinishExecutionInput,
  ): Promise<ExecutionRecord | null> {
    return this.withStore((store) =>
      store.serialized(`execution:${executionId}`, async () => {
        while (true) {
          const row = await this.readRow(store, cwd, executionId);
          if (!row) return null;
          const current = parseExecutionRecord(row.record_json);
          if (!current) return null;
          if (
            TERMINAL_STATUSES.has(current.status) &&
            (current.status === input.status ||
              current.kind !== "job" ||
              !input.authoritative_job_id ||
              current.correlation.job_id !== input.authoritative_job_id)
          )
            return current;
          const event = eventFromFinish(current, input);
          const next = applyExecutionUpdate(current, event);
          // A separate Worker can finish the same execution using its own connection.
          const result = await store.run(
            "UPDATE execution_records SET record_json = ?, updated_at = ? WHERE execution_id = ? AND workspace_path = ? AND record_json = ?",
            [JSON.stringify(next), Date.now(), executionId, current.workspace_id, row.record_json],
          );
          if (Number(result.changes) === 0) continue;
          if (current.producer !== WORKSPACE_FILE_MUTATION_PRODUCER) emitExecutionEvent(cwd, event);
          return next;
        }
      }),
    );
  }
}

/** Running kernel rows without an owner predate the gateway ownership record.
 * A live owner protects admitted cells for their whole queue and run lifetime. */
function fileExecutionOwnerAlive(pid: number, identity: string | null): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
  if (!identity) return true;
  const current = ownerProcessIdentity(pid, process.platform);
  return current === null || current.value === identity;
}

function isRecord(record: ExecutionRecord | null): record is ExecutionRecord {
  return record !== null;
}

export function executionRecordFromStart(
  cwd: string,
  executionId: string,
  input: StartExecutionInput,
): ExecutionRecord {
  const startedAt = input.created_at ?? new Date().toISOString();
  return executionRecordSchema.parse({
    schema_version: 1,
    execution_id: executionId,
    kind: input.kind,
    surface: input.surface,
    status: "running",
    workspace_id: workspaceIdentity(cwd),
    created_at: startedAt,
    started_at: startedAt,
    producer: input.producer,
    correlation: input.correlation ?? {},
    request: input.request ?? {},
    runtime: input.runtime ?? {},
    result: {},
    files: { read: input.files?.read ?? [], written: input.files?.written ?? [] },
    artifacts: input.artifacts ?? [],
  });
}

export function executionRecordInsert(record: ExecutionRecord): SqlStatement {
  const createdAt = Date.parse(record.created_at);
  return {
    sql: `INSERT INTO execution_records
      (execution_id, workspace_path, record_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(execution_id) DO NOTHING`,
    params: [
      record.execution_id,
      record.workspace_id,
      JSON.stringify(record),
      Number.isFinite(createdAt) ? createdAt : Date.now(),
      Date.now(),
    ],
  };
}

function statementArgs(statement: SqlStatement): [string, NonNullable<SqlStatement["params"]>] {
  return [statement.sql, statement.params ?? []];
}

function eventFromRecord(record: ExecutionRecord, type: ExecutionEventType): ExecutionEvent {
  return executionEventSchema.parse({
    schema_version: 1,
    event_id: `event_${randomUUID().replaceAll("-", "")}`,
    execution_id: record.execution_id,
    sequence: 1,
    event_type: type,
    kind: record.kind,
    surface: record.surface,
    workspace_id: record.workspace_id,
    created_at: new Date().toISOString(),
    producer: record.producer,
    payload: {
      started_at: record.started_at,
      correlation: record.correlation,
      request: record.request,
      runtime: record.runtime,
      files: record.files,
      artifacts: record.artifacts,
    },
  });
}

function eventFromFinish(current: ExecutionRecord, input: FinishExecutionInput): ExecutionEvent {
  return executionEventSchema.parse({
    schema_version: 1,
    event_id: `event_${randomUUID().replaceAll("-", "")}`,
    execution_id: current.execution_id,
    sequence: 2,
    event_type: eventTypeForStatus(input.status),
    kind: current.kind,
    surface: current.surface,
    workspace_id: current.workspace_id,
    created_at: new Date().toISOString(),
    producer: input.producer,
    payload: {
      status: input.status,
      ended_at: input.ended_at ?? new Date().toISOString(),
      result: input.result ?? {},
      files: { read: input.files?.read ?? [], written: input.files?.written ?? [] },
      artifacts: input.artifacts ?? [],
      ...(input.usage ? { usage: input.usage } : {}),
      ...(current.kind === "job" && input.authoritative_job_id === current.correlation.job_id
        ? { replace_result: true }
        : {}),
    },
  });
}

function applyExecutionUpdate(previous: ExecutionRecord, event: ExecutionEvent): ExecutionRecord {
  const payload = event.payload;
  return executionRecordSchema.parse({
    ...previous,
    status: statusForEvent(event),
    ended_at: stringValue(payload.ended_at) ?? previous.ended_at,
    producer: event.producer,
    correlation: { ...previous.correlation, ...objectValue(payload.correlation) },
    request: { ...previous.request, ...objectValue(payload.request) },
    runtime: { ...previous.runtime, ...objectValue(payload.runtime) },
    result: {
      ...(payload.replace_result === true ? {} : previous.result),
      ...objectValue(payload.result),
    },
    files: mergeFiles(previous.files, filesValue(payload.files)),
    artifacts: mergeArtifacts(previous.artifacts, artifactRefs(payload.artifacts)),
    usage: { ...(previous.usage ?? {}), ...objectValue(payload.usage) },
  });
}

function eventTypeForStatus(status: FinishExecutionInput["status"]): ExecutionEventType {
  if (status === "succeeded") return "execution.completed";
  if (status === "cancelled") return "execution.cancelled";
  if (status === "interrupted") return "execution.interrupted";
  return "execution.failed";
}

function statusForEvent(event: ExecutionEvent): ExecutionStatus {
  const explicit = event.payload.status;
  if (typeof explicit === "string") {
    const parsed = executionRecordSchema.shape.status.safeParse(explicit);
    if (parsed.success) return parsed.data;
  }
  if (event.event_type === "execution.completed") return "succeeded";
  if (event.event_type === "execution.cancelled") return "cancelled";
  if (event.event_type === "execution.interrupted") return "interrupted";
  if (event.event_type === "execution.failed") return "failed";
  return "running";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function filesValue(value: unknown): {
  read: ExecutionFileEvidence[];
  written: ExecutionFileEvidence[];
} {
  const object = objectValue(value);
  const parse = (items: unknown): ExecutionFileEvidence[] =>
    Array.isArray(items)
      ? items.flatMap((item) => {
          const parsed = executionFileEvidenceSchemaSafe(item);
          return parsed ? [parsed] : [];
        })
      : [];
  return { read: parse(object.read), written: parse(object.written) };
}

function executionFileEvidenceSchemaSafe(value: unknown): ExecutionFileEvidence | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (typeof item.path !== "string" || !item.path) return null;
  if (!["explicit", "snapshot", "runtime_audit", "declared"].includes(String(item.detection)))
    return null;
  return item as ExecutionFileEvidence;
}

function artifactRefs(value: unknown): ExecutionArtifactRef[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.artifact_id !== "string" ||
      !Number.isInteger(candidate.version) ||
      !["input", "output"].includes(String(candidate.relation))
    )
      return [];
    return [candidate as ExecutionArtifactRef];
  });
}

function mergeFiles(
  left: { read: ExecutionFileEvidence[]; written: ExecutionFileEvidence[] },
  right: { read: ExecutionFileEvidence[]; written: ExecutionFileEvidence[] },
) {
  const merge = (items: ExecutionFileEvidence[]) => [
    ...new Map(items.map((item) => [`${item.path}\0${item.detection}`, item])).values(),
  ];
  return {
    read: merge([...left.read, ...right.read]),
    written: merge([...left.written, ...right.written]),
  };
}

function mergeArtifacts(
  left: ExecutionArtifactRef[],
  right: ExecutionArtifactRef[],
): ExecutionArtifactRef[] {
  return [
    ...new Map(
      [...left, ...right].map((item) => [
        `${item.artifact_id}\0${item.version}\0${item.relation}`,
        item,
      ]),
    ).values(),
  ];
}

export const executionRepository = new ExecutionRepository();
