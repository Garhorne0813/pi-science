import { SESSION_CREATE_RECORD_TTL_MS } from "./core-session-command.js";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  JSONL_STORAGE_VERSION,
  branchTip,
  laneConfig,
  laneState,
  prepareStorageCommit,
  projectForkCurrentStateWrite,
  resolveListReadOptions,
  validateCommittedWrites,
  type CommitResult,
  type CommittedWrite,
  type SessionStats,
  type StorageBranchScan,
  type UsageRow,
} from "@earendil-works/pi-agent-core";
import {
  isCoreMutation,
  type CoreCommand,
  type CoreMutation,
  type CoreOwnership,
  type CoreRead,
  type CoreSessionMetadata,
} from "./core-session-command.js";

type Key = [workspace: string, sessionId: string];
type JsonRow = { payload_json: string };
type ValuesRow = JsonRow & { namespace: string; key: string; seq: number };
type SessionRow = {
  session_id: string;
  storage_version: number;
  parent_session_id: string | null;
  created_at: number;
  modified_at: number;
  next_seq: number;
  stats_json: string;
};

const sessionKey = "workspace_path = ? AND session_id = ?";
const emptyStats: SessionStats = {
  messageCount: 0,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};

function sessionMetadata(workspace: string, row: SessionRow): CoreSessionMetadata {
  return {
    id: row.session_id,
    cwd: workspace,
    storageVersion: row.storage_version,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    nextSeq: row.next_seq,
    parentSessionId: row.parent_session_id ?? undefined,
  };
}

function json(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Core storage requires a JSON value");
  return encoded;
}

function parsed(row: JsonRow): unknown {
  return JSON.parse(row.payload_json);
}

function stored(row: ValuesRow) {
  return {
    address: { namespace: row.namespace, key: row.key, kind: "value" },
    seq: row.seq,
    value: parsed(row),
  };
}

function session(db: DatabaseSync, key: Key) {
  return db.prepare(`SELECT * FROM core_sessions WHERE ${sessionKey}`).get(...key) as
    | SessionRow
    | undefined;
}

function requireSession(db: DatabaseSync, key: Key) {
  const row = session(db, key);
  if (!row) throw new Error("Core session not found");
  if (row.storage_version !== JSONL_STORAGE_VERSION)
    throw new Error("Unsupported Core session storage version");
  return row;
}

function insertSession(db: DatabaseSync, key: Key, now: number, owner: CoreOwnership) {
  const timestamp = new Date(now).toISOString();
  // Registry owns the tombstone even after the Core rows have been removed.
  db.prepare(
    `INSERT INTO session_registry
    (workspace_path, session_id, backend, state, target, purpose, parent_session_id, created_at, updated_at)
    VALUES (?, ?, 'agent-core', 'active', ?, ?, ?, ?, ?)`,
  ).run(...key, key[1], owner.purpose, owner.parentSessionId ?? null, timestamp, timestamp);
  db.prepare(
    `INSERT INTO core_sessions
    (workspace_path, session_id, parent_session_id, storage_version, created_at, modified_at, next_seq, stats_json)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(...key, owner.parentSessionId ?? null, JSONL_STORAGE_VERSION, now, now, json(emptyStats));
}

function applyWrite(db: DatabaseSync, key: Key, write: CommittedWrite) {
  switch (write.kind) {
    case "entry": {
      const { kind: _kind, ...entry } = write;
      db.prepare(
        `INSERT INTO core_entries
        (workspace_path, session_id, id, seq, kind, parent_id, entry_type, custom_type, payload_json)
        VALUES (?, ?, ?, ?, 'entry', ?, ?, ?, ?)`,
      ).run(
        ...key,
        entry.id,
        entry.seq,
        entry.parentId,
        entry.type,
        entry.type === "custom" ? entry.customType : null,
        json(entry),
      );
      return;
    }
    case "usage": {
      const { kind: _kind, ...usage } = write;
      db.prepare(
        `INSERT INTO core_entries
        (workspace_path, session_id, id, seq, kind, payload_json) VALUES (?, ?, ?, ?, 'usage', ?)`,
      ).run(...key, usage.id, usage.seq, json(usage));
      return;
    }
    case "value":
      if (write.op === "set") {
        db.prepare(
          `INSERT INTO core_values VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace_path, session_id, namespace, key) DO UPDATE SET
            seq = excluded.seq, payload_json = excluded.payload_json`,
        ).run(...key, write.namespace, write.key, write.seq, json(write.value));
      } else {
        db.prepare(`DELETE FROM core_values WHERE ${sessionKey} AND namespace = ? AND key = ?`).run(
          ...key,
          write.namespace,
          write.key,
        );
      }
      return;
    case "list":
      if (write.op === "append") {
        db.prepare("INSERT INTO core_list_elements VALUES (?, ?, ?, ?, ?, ?)").run(
          ...key,
          write.namespace,
          write.key,
          write.seq,
          json(write.value),
        );
      } else {
        db.prepare(
          `DELETE FROM core_list_elements WHERE ${sessionKey} AND namespace = ? AND key = ?`,
        ).run(...key, write.namespace, write.key);
      }
  }
}

function addUsage(totals: SessionStats["usage"], usage: UsageRow["usage"]) {
  for (const metric of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const)
    totals[metric] += usage[metric];
  for (const metric of ["cacheWrite1h", "reasoning"] as const) {
    if (usage[metric] !== undefined) totals[metric] = (totals[metric] ?? 0) + usage[metric];
  }
  for (const metric of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
    totals.cost[metric] += usage.cost[metric];
}

function commit(db: DatabaseSync, key: Key, request: Extract<CoreMutation, { action: "commit" }>) {
  const row = requireSession(db, key);
  const fingerprint = createHash("sha256").update(json(request.writes)).digest("hex");
  const receipt = db
    .prepare(
      `SELECT fingerprint, result_json FROM core_commits
    WHERE ${sessionKey} AND request_id = ?`,
    )
    .get(...key, request.requestId) as { fingerprint: string; result_json: string } | undefined;
  if (receipt) {
    if (receipt.fingerprint !== fingerprint)
      throw new Error("Core commit request ID has different writes");
    // A commit whose WAL sync failed can still be visible after reopening.
    // Change the receipt's bytes so COMMIT with synchronous=FULL must sync the
    // WAL before acknowledging this replay, without reapplying the Core writes.
    db.prepare(
      `UPDATE core_commits SET replay_sync = 1 - replay_sync
        WHERE ${sessionKey} AND request_id = ?`,
    ).run(...key, request.requestId);
    return JSON.parse(receipt.result_json) as CommitResult;
  }
  const now = Date.now();
  const prepared = prepareStorageCommit(request.writes, row.next_seq, now);
  const getKind = db.prepare(`SELECT kind FROM core_entries WHERE ${sessionKey} AND id = ?`);
  validateCommittedWrites(prepared.writes, row.next_seq, {
    hasEntryId: (id) => getKind.get(...key, id)?.kind === "entry",
    hasEntryOrUsageId: (id) => getKind.get(...key, id) !== undefined,
  });
  const stats = JSON.parse(row.stats_json) as SessionStats;
  for (const write of prepared.writes) {
    applyWrite(db, key, write);
    if (write.kind === "usage") addUsage(stats.usage, write.usage);
    if (write.kind === "entry" && write.type === "message") stats.messageCount++;
  }
  const result: CommitResult = { ...prepared.result, stats };
  if (prepared.writes.length) {
    db.prepare(
      `UPDATE core_sessions SET next_seq = ?, modified_at = ?, stats_json = ?
      WHERE ${sessionKey}`,
    ).run(row.next_seq + prepared.writes.length, now, json(stats), ...key);
  }
  db.prepare(
    "INSERT INTO core_commits (workspace_path, session_id, request_id, fingerprint, result_json) VALUES (?, ?, ?, ?, ?)",
  ).run(...key, request.requestId, fingerprint, json(result));
  return result;
}

const ancestry = `WITH RECURSIVE path(id, seq, parent_id, entry_type, custom_type) AS (
    SELECT id, seq, parent_id, entry_type, custom_type FROM core_entries
      WHERE ${sessionKey} AND kind = 'entry' AND id = ?
    UNION ALL
    SELECT entry.id, entry.seq, entry.parent_id, entry.entry_type, entry.custom_type
      FROM path JOIN core_entries AS entry ON entry.id = path.parent_id
      WHERE entry.workspace_path = ? AND entry.session_id = ? AND entry.kind = 'entry'
  )`;

function branch(db: DatabaseSync, key: Key, query: StorageBranchScan, structure: boolean) {
  if (
    !db
      .prepare(`SELECT 1 FROM core_entries WHERE ${sessionKey} AND id = ? AND kind = 'entry'`)
      .get(...key, query.start)
  )
    throw new Error(`Unknown branch start: ${query.start}`);
  const ascending = query.order === "oldestFirst";
  const order = ascending ? "ASC" : "DESC";
  const compare = ascending ? ">" : "<";
  const stop = ascending ? "MIN" : "MAX";
  const points = db
    .prepare(
      `${ancestry},
    stopping_point AS (SELECT ${stop}(seq) AS seq FROM path WHERE id = ? OR entry_type = ?),
    selected AS (
      SELECT path.id, path.seq FROM path CROSS JOIN stopping_point
      WHERE (stopping_point.seq IS NULL OR path.seq ${ascending ? "<=" : ">="} stopping_point.seq)
        AND (? IS NULL OR entry_type = ?) AND (? IS NULL OR custom_type = ?)
        AND (? IS NULL OR path.seq ${compare} ?)
      ORDER BY path.seq ${order} LIMIT ?
    )
    SELECT payload_json FROM selected JOIN core_entries AS entry ON entry.id = selected.id
    WHERE entry.workspace_path = ? AND entry.session_id = ?
    ORDER BY selected.seq ${order}`,
    )
    .all(
      ...key,
      query.start,
      ...key,
      query.stopAtId ?? null,
      query.stopAtType ?? null,
      query.type ?? null,
      query.type ?? null,
      query.customType ?? null,
      query.customType ?? null,
      query.cursor?.seq ?? null,
      query.cursor?.seq ?? null,
      limit(query.limit),
      ...key,
    ) as JsonRow[];
  if (!structure) return points.map(parsed);
  return points.map(({ payload_json }) => {
    const { id, parentId, seq, timestamp, type, customType } = JSON.parse(payload_json);
    return {
      id,
      parentId,
      seq,
      timestamp,
      type,
      ...(customType === undefined ? {} : { customType }),
    };
  });
}

function limit(n: number | undefined) {
  return n === undefined ? -1 : Math.max(0, Math.trunc(n));
}

function read(db: DatabaseSync, workspace: string, command: CoreRead): unknown {
  if (command.action === "list") {
    const rows = db
      .prepare(
        `SELECT c.* FROM core_sessions c WHERE c.workspace_path = ?
          AND NOT EXISTS (SELECT 1 FROM session_create_receipts r
            WHERE r.workspace_path = c.workspace_path AND r.session_id = c.session_id
              AND r.initialization_json IS NOT NULL AND r.initialized_at IS NULL)
      ORDER BY modified_at DESC, session_id`,
      )
      .all(workspace) as SessionRow[];
    return rows.map((row) => sessionMetadata(workspace, row));
  }
  const key: Key = [workspace, command.sessionId];
  switch (command.action) {
    case "metadataAfterWrites":
    case "metadata": {
      const row = session(db, key);
      return row ? sessionMetadata(workspace, row) : null;
    }
    case "stats":
      return JSON.parse(requireSession(db, key).stats_json);
    case "deliveries": {
      const rows = db
        .prepare(
          `SELECT payload_json FROM core_entries INDEXED BY core_entries_delivery
        WHERE ${sessionKey} AND kind = 'entry' AND entry_type = 'message'
          AND json_extract(payload_json, '$.message.role') = 'user'
          AND json_extract(payload_json, '$.message.client_message_id') IN (SELECT value FROM json_each(?))
          AND EXISTS (SELECT 1 FROM session_registry WHERE ${sessionKey} AND state = 'active')
        ORDER BY seq DESC`,
        )
        .all(...key, json(command.ids), ...key) as JsonRow[];
      return rows.map(parsed);
    }
    case "entries": {
      const rows = db
        .prepare(
          `SELECT entry.payload_json FROM json_each(?) AS requested
        JOIN core_entries AS entry ON entry.id = requested.value
        WHERE entry.workspace_path = ? AND entry.session_id = ? AND entry.kind = 'entry'`,
        )
        .all(json(command.ids), ...key) as JsonRow[];
      return rows.map(parsed);
    }
    case "value": {
      const row = db
        .prepare(`SELECT * FROM core_values WHERE ${sessionKey} AND namespace = ? AND key = ?`)
        .get(...key, command.address.namespace, command.address.key) as ValuesRow | undefined;
      return row ? stored(row) : null;
    }
    case "values": {
      // SQLite's substr counts Unicode code points, including non-BMP keys.
      const prefix = command.address.key;
      return (
        db
          .prepare(
            `SELECT * FROM core_values WHERE ${sessionKey} AND namespace = ?
        AND substr(key, 1, length(?)) = ? ORDER BY key`,
          )
          .all(...key, command.address.namespace, prefix, prefix) as ValuesRow[]
      ).map(stored);
    }
    case "listElements": {
      const options = resolveListReadOptions(command.options);
      const descending = options.order === "desc";
      return (
        db
          .prepare(
            `SELECT seq, payload_json FROM core_list_elements
        WHERE ${sessionKey} AND namespace = ? AND key = ? AND seq ${descending ? "<" : ">"} ?
        ORDER BY seq ${descending ? "DESC" : "ASC"} LIMIT ?`,
          )
          .all(
            ...key,
            command.address.namespace,
            command.address.key,
            options.cursor?.seq ?? (descending ? Number.MAX_SAFE_INTEGER : 0),
            options.limit,
          ) as (JsonRow & { seq: number })[]
      ).map((row) => ({ seq: row.seq, value: parsed(row) }));
    }
    case "branch":
    case "branchStructure":
      return branch(db, key, command.query, command.action === "branchStructure");
    case "scanEntries":
    case "usage": {
      const query = command.query;
      const type = command.action === "scanEntries" ? command.query.type : undefined;
      const customType = command.action === "scanEntries" ? command.query.customType : undefined;
      return (
        db
          .prepare(
            `SELECT payload_json FROM core_entries
        WHERE ${sessionKey} AND kind = ? AND seq BETWEEN ? AND ?
          AND (? IS NULL OR entry_type = ?) AND (? IS NULL OR custom_type = ?)
        ORDER BY seq ${query.order === "desc" ? "DESC" : "ASC"} LIMIT ?`,
          )
          .all(
            ...key,
            command.action === "usage" ? "usage" : "entry",
            query.fromSeq ?? 0,
            query.toSeq ?? Number.MAX_SAFE_INTEGER,
            type ?? null,
            type ?? null,
            customType ?? null,
            customType ?? null,
            limit(query.limit),
          ) as JsonRow[]
      ).map(parsed);
    }
  }
}

function fork(
  db: DatabaseSync,
  key: Key,
  options: Extract<CoreMutation, { action: "fork" }>["options"],
) {
  const source = requireSession(db, key);
  const target: Key = [key[0], options.id];
  const now = Date.now();
  insertSession(db, target, now, { purpose: "conversation", parentSessionId: key[1] });

  let plan: Parameters<typeof projectForkCurrentStateWrite>[1] = { scope: "tree" };
  if (options.scope === "tree") {
    db.prepare(
      `INSERT INTO core_entries
      SELECT ?, ?, id, seq, kind, parent_id, entry_type, custom_type, payload_json
      FROM core_entries WHERE ${sessionKey} AND kind = 'entry'`,
    ).run(...target, ...key);
  } else {
    const get = db.prepare(
      `SELECT payload_json FROM core_values WHERE ${sessionKey} AND namespace = ? AND key = ?`,
    );
    const tip = get.get(...key, branchTip(options.branch).namespace, options.branch) as
      | JsonRow
      | undefined;
    if (!tip) throw new Error(`Unknown source branch: ${options.branch}`);
    if (
      !get.get(...key, laneConfig(options.branch).namespace, options.branch) ||
      !get.get(...key, laneState(options.branch).namespace, options.branch)
    )
      throw new Error(`Source branch "${options.branch}" is not a configured AgentLane`);
    const start = parsed(tip) as string | null;
    const entry = options.entryId ?? start;
    let destinationTip: string | null = null;
    if (start !== null && entry !== null) {
      const point = db
        .prepare(`${ancestry} SELECT id, parent_id FROM path WHERE id = ?`)
        .get(...key, start, ...key, entry) as { id: string; parent_id: string | null } | undefined;
      if (!point)
        throw new Error(`Fork entry ${entry} is not on source branch "${options.branch}"`);
      destinationTip = options.position === "before" ? point.parent_id : point.id;
    } else if (entry !== null) {
      throw new Error(`Fork entry ${entry} is not on source branch "${options.branch}"`);
    }
    if (destinationTip !== null) {
      db.prepare(
        `${ancestry} INSERT INTO core_entries
        SELECT ?, ?, e.id, e.seq, e.kind, e.parent_id, e.entry_type, e.custom_type, e.payload_json
        FROM path JOIN core_entries e ON e.id = path.id
        WHERE e.workspace_path = ? AND e.session_id = ?`,
      ).run(...key, destinationTip, ...key, ...target, ...key);
    }
    plan = { scope: "branch", branch: options.branch, destinationTip };
  }
  const getCopied = db.prepare(`SELECT 1 FROM core_entries WHERE ${sessionKey} AND id = ?`);
  const isCopied = (id: string) => getCopied.get(...target, id) !== undefined;
  for (const table of ["core_values", "core_list_elements"] as const) {
    const rows = db
      .prepare(`SELECT namespace, key, seq, payload_json FROM ${table} WHERE ${sessionKey}`)
      .iterate(...key) as Iterable<ValuesRow>;
    for (const row of rows) {
      const { namespace, key: addressKey, seq } = row;
      const common = { namespace, key: addressKey, seq, value: parsed(row) };
      const write = projectForkCurrentStateWrite(
        table === "core_values"
          ? { kind: "value", op: "set", ...common }
          : { kind: "list", op: "append", ...common },
        plan,
        isCopied,
      );
      if (write) applyWrite(db, target, write);
    }
  }
  const count = db
    .prepare(
      `SELECT COUNT(*) AS count FROM core_entries WHERE ${sessionKey} AND entry_type = 'message'`,
    )
    .get(...target)!.count as number;
  db.prepare(`UPDATE core_sessions SET next_seq = ?, stats_json = ? WHERE ${sessionKey}`).run(
    source.next_seq,
    json({ ...emptyStats, messageCount: count }),
    ...target,
  );
  return sessionMetadata(target[0], requireSession(db, target));
}

function mutate(db: DatabaseSync, workspace: string, command: CoreMutation): unknown {
  const key: Key = [workspace, command.sessionId];
  switch (command.action) {
    case "create": {
      const now = Date.now();
      insertSession(db, key, now, command.ownership);
      if (command.creationReceipt) {
        const { keyHash, initialization } = command.creationReceipt;
        const saved = db
          .prepare(
            `INSERT INTO session_create_receipts
             (workspace_path, key_sha256, session_id, expires_at, initialization_json, initialized_at)
           VALUES (?, ?, ?, ?, ?, NULL)
           ON CONFLICT (workspace_path, key_sha256) DO UPDATE SET
             session_id = excluded.session_id, expires_at = excluded.expires_at,
             initialization_json = excluded.initialization_json, initialized_at = NULL
           WHERE (session_create_receipts.initialized_at IS NOT NULL OR session_create_receipts.initialization_json IS NULL)
             AND session_create_receipts.expires_at < ?`,
          )
          .run(
            workspace,
            keyHash,
            key[1],
            now + SESSION_CREATE_RECORD_TTL_MS,
            json(initialization),
            now,
          );
        if (!saved.changes) throw new Error("Session creation key already has a live receipt");
        db.prepare(
          `DELETE FROM session_create_receipts WHERE (workspace_path, key_sha256) IN (
          SELECT workspace_path, key_sha256 FROM session_create_receipts
          WHERE (initialized_at IS NOT NULL OR initialization_json IS NULL) AND expires_at < ?
          ORDER BY expires_at LIMIT 128
        )`,
        ).run(now);
      }
      return sessionMetadata(workspace, requireSession(db, key));
    }
    case "openHidden": {
      const linked = db
        .prepare(
          `SELECT session_id FROM core_task_links
        WHERE workspace_path = ? AND task_key = ?`,
        )
        .get(workspace, command.taskKey);
      if (linked)
        return sessionMetadata(
          workspace,
          requireSession(db, [workspace, String(linked.session_id)]),
        );
      insertSession(db, key, Date.now(), command.ownership);
      db.prepare("INSERT INTO core_task_links VALUES (?, ?, ?)").run(
        workspace,
        command.taskKey,
        key[1],
      );
      return sessionMetadata(workspace, requireSession(db, key));
    }
    case "delete": {
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE session_registry SET state = 'deleted', updated_at = ?, revision = revision + 1
        WHERE ${sessionKey} AND state = 'active'`,
      ).run(now, ...key);
      db.prepare(`DELETE FROM core_sessions WHERE ${sessionKey}`).run(...key);
      return null;
    }
    case "fork":
      return fork(db, key, command.options);
    case "commit":
      return commit(db, key, command);
  }
}

export function executeCore(db: DatabaseSync, workspace: string, command: CoreCommand): unknown {
  const writes = isCoreMutation(command);
  // Multi-statement branch reads use one read snapshot. All writes, including forks,
  // reserve their sequence and publish their results in one Writer transaction.
  db.exec(writes ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = writes ? mutate(db, workspace, command) : read(db, workspace, command);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      // SQLITE_FULL and other native failures may have already ended the transaction.
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      // Propagate the original transaction failure.
    }
    throw error;
  }
}
