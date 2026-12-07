import type { DatabaseSync } from "node:sqlite";
import {
  readsEventJournal,
  type EventCommand,
  type EventPublishResult,
  type EventReplay,
  type JournalEvent,
  type TurnArtifactRecord,
  type TurnLifecycleState,
} from "./event-journal-command.js";

type Key = [workspace: string, sessionId: string];
type Stream = {
  active_epoch: string | null;
  last_ordinal: number;
  last_event_id: string | null;
  retained_bytes: number;
  retained_count: number;
  requires_sort: number;
};
type Publish = Extract<EventCommand, { action: "publish" }>;
const keyWhere = "workspace_path = ? AND session_id = ?";
const eventColumns = "event_type AS event, event_id AS id, data, created_at";

function stream(db: DatabaseSync, key: Key): Stream | undefined {
  return db.prepare(`SELECT * FROM session_streams WHERE ${keyWhere}`).get(...key) as
    | Stream
    | undefined;
}

function nextTurn(db: DatabaseSync, key: Key): number {
  const counter = db
    .prepare(`SELECT last_ordinal FROM session_turn_counters WHERE ${keyWhere}`)
    .get(...key);
  return Number(counter?.last_ordinal ?? 0) + 1;
}

function reserveTurn(db: DatabaseSync, key: Key, preferred?: number | null): number {
  const ordinal = Math.max(nextTurn(db, key), Number.isSafeInteger(preferred) ? preferred! : 0);
  db.prepare(
    `INSERT INTO session_turn_counters VALUES (?, ?, ?)
    ON CONFLICT (workspace_path, session_id) DO UPDATE SET last_ordinal = excluded.last_ordinal`,
  ).run(...key, ordinal);
  return ordinal;
}

function addTurn(db: DatabaseSync, key: Key, turn: TurnArtifactRecord): number | null {
  if (turn.session_id !== key[1]) throw new Error("Artifact summary belongs to another session");
  if (
    db
      .prepare(`SELECT 1 FROM turn_artifacts WHERE ${keyWhere} AND turn_id = ?`)
      .get(...key, turn.turn_id)
  )
    return null;
  const lifecycle = db
    .prepare(`SELECT turn_ordinal FROM turn_lifecycles WHERE ${keyWhere} AND turn_id = ?`)
    .get(...key, turn.turn_id);
  const ordinal =
    typeof lifecycle?.turn_ordinal === "number"
      ? lifecycle.turn_ordinal
      : reserveTurn(db, key, turn.turn_ordinal);
  db.prepare("INSERT INTO turn_artifacts VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    ...key,
    turn.turn_id,
    ordinal,
    turn.assistant_message_id,
    turn.ended_at,
    JSON.stringify(turn.artifacts),
  );
  return ordinal;
}

function turnState(db: DatabaseSync, key: Key, operationId: string): TurnLifecycleState | null {
  const row = db
    .prepare(`SELECT * FROM turn_lifecycles WHERE ${keyWhere} AND operation_id = ?`)
    .get(...key, operationId);
  if (!row) return null;
  return {
    operationId,
    baseline: row.baseline_json === null ? null : JSON.parse(String(row.baseline_json)),
    turnId: String(row.turn_id),
    turnOrdinal: typeof row.turn_ordinal === "number" ? row.turn_ordinal : undefined,
    started: row.started === 1,
    completed: row.completed === 1,
  };
}

function cursorParts(id: string | null) {
  if (!id) return null;
  const position = id.lastIndexOf(":");
  const suffix = id.slice(position + 1);
  const sequence = Number(suffix);
  return position > 0 && /^\d+$/.test(suffix) && Number.isSafeInteger(sequence)
    ? { epoch: id.slice(0, position), sequence }
    : null;
}

function replay(db: DatabaseSync, key: Key, cursor: string | null, limit?: number): EventReplay {
  const state = stream(db, key);
  if (limit !== undefined && (state?.retained_bytes ?? 0) > limit) return { outcome: "limit" };
  // The allocating publisher only writes in order. A direct append can
  // supply older sequence numbers, so preserve its original replay semantics.
  if (state?.requires_sort) {
    const events = db
      .prepare(
        `SELECT ${eventColumns} FROM session_events
      WHERE ${keyWhere} ORDER BY ordinal`,
      )
      .all(...key) as unknown as JournalEvent[];
    events.sort((left, right) => {
      const a = cursorParts(left.id);
      const b = cursorParts(right.id);
      return a && b && a.epoch === b.epoch ? a.sequence - b.sequence : 0;
    });
    const position = cursor ? events.findIndex((event) => event.id === cursor) : -1;
    if (cursor && position === -1) return { outcome: "missing" };
    return { outcome: "ok", events: events.slice(position + 1) };
  }
  const after = cursor
    ? db
        .prepare(`SELECT ordinal FROM session_events WHERE ${keyWhere} AND event_id = ?`)
        .get(...key, cursor)?.ordinal
    : 0;
  if (after === undefined) return { outcome: "missing" };
  const events = db
    .prepare(
      `SELECT ${eventColumns} FROM session_events
    WHERE ${keyWhere} AND ordinal > ? ORDER BY ordinal`,
    )
    .all(...key, after) as unknown as JournalEvent[];
  return { outcome: "ok", events };
}

function trim(
  db: DatabaseSync,
  key: Key,
  state: Pick<Stream, "retained_bytes" | "retained_count" | "last_ordinal">,
  retention: Publish["retention"],
) {
  if (state.retained_bytes <= retention.maxBytes && state.retained_count <= retention.maxRecords)
    return state;
  const cut = db
    .prepare(
      `SELECT MIN(ordinal) AS ordinal, SUM(byte_size) AS bytes, COUNT(*) AS count
    FROM (
      SELECT ordinal, byte_size, SUM(byte_size) OVER (ORDER BY ordinal DESC) AS bytes_through
      FROM session_events WHERE ${keyWhere}
      ORDER BY ordinal DESC LIMIT ?
    ) WHERE bytes_through <= ? OR ordinal = ?`,
    )
    .get(
      ...key,
      retention.maxRecords,
      Math.min(retention.targetBytes, retention.maxBytes),
      state.last_ordinal,
    )!;
  db.prepare(`DELETE FROM session_events WHERE ${keyWhere} AND ordinal < ?`).run(
    ...key,
    cut.ordinal!,
  );
  return { ...state, retained_bytes: Number(cut.bytes), retained_count: Number(cut.count) };
}

function publish(db: DatabaseSync, key: Key, command: Publish): EventPublishResult {
  const previous = stream(db, key);
  if (
    command.guard &&
    ((previous?.active_epoch ?? null) !== command.guard.expectedEpoch ||
      Atomics.load(command.guard.decision, 0) !== 0)
  )
    return { outcome: "cancelled" };

  if (command.publishId) {
    const duplicate = db
      .prepare(`SELECT 1 FROM session_events WHERE ${keyWhere} AND publish_id = ?`)
      .get(...key, command.publishId);
    if (duplicate) return { outcome: "duplicate" };
  }
  if (command.event.id && !command.allocate) {
    const duplicate = db
      .prepare(`SELECT ${eventColumns} FROM session_events WHERE ${keyWhere} AND event_id = ?`)
      .get(...key, command.event.id);
    if (duplicate) {
      if (duplicate.event !== command.event.event || duplicate.data !== command.event.data)
        throw new Error("Event cursor was already used with different content");
      return { outcome: "duplicate" };
    }
  }
  const epoch = command.epoch;
  const knownEpoch =
    epoch === null
      ? undefined
      : db
          .prepare(
            `SELECT sequence FROM session_stream_epochs
    WHERE ${keyWhere} AND epoch = ?`,
          )
          .get(...key, epoch);
  if (knownEpoch && previous?.active_epoch !== epoch) return { outcome: "cancelled" };

  const event: JournalEvent = { ...command.event };
  const payload = command.allocate
    ? (JSON.parse(event.data) as Record<string, unknown>)
    : undefined;
  const priorSequence = Number(knownEpoch?.sequence ?? 0);
  let sequence = priorSequence;
  let unordered = false;
  if (command.allocate) {
    if (!epoch || !payload) throw new Error("Event sequence allocation requires an epoch and body");
    sequence++;
    event.id = `${epoch}:${sequence}`;
    payload.eventId = event.id;
    payload.seq = sequence;
  } else if (epoch && event.id) {
    const observed = Number(event.id.slice(epoch.length + 1));
    unordered = observed < priorSequence;
    sequence = Math.max(sequence, observed);
  }
  if (command.turn) {
    if (!payload) throw new Error("An artifact publication requires an allocated event");
    const ordinal = addTurn(db, key, command.turn);
    if (ordinal === null) return { outcome: "duplicate" };
    payload.turnOrdinal = ordinal;
    if (payload.payload && typeof payload.payload === "object")
      Object.assign(payload.payload, { turnOrdinal: ordinal });
    db.prepare(
      `UPDATE turn_lifecycles SET completed = 1, baseline_json = NULL
      WHERE ${keyWhere} AND turn_id = ?`,
    ).run(...key, command.turn.turn_id);
  }
  if (payload) event.data = JSON.stringify(payload);
  const bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 1;
  if (bytes > command.retention.maxRecordBytes)
    throw new Error(`event record exceeds ${command.retention.maxRecordBytes} serialized bytes`);

  if (!previous)
    db.prepare("INSERT INTO session_streams (workspace_path, session_id) VALUES (?, ?)").run(
      ...key,
    );
  if (epoch !== null)
    db.prepare(
      `INSERT INTO session_stream_epochs VALUES (?, ?, ?, ?)
      ON CONFLICT (workspace_path, session_id, epoch) DO UPDATE SET sequence = excluded.sequence`,
    ).run(...key, epoch, sequence);

  const ordinal = (previous?.last_ordinal ?? 0) + 1;
  db.prepare("INSERT INTO session_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    ...key,
    ordinal,
    event.id,
    command.publishId ?? null,
    event.event,
    event.data,
    event.created_at,
    bytes,
  );
  const retained = trim(
    db,
    key,
    {
      last_ordinal: ordinal,
      retained_bytes: (previous?.retained_bytes ?? 0) + bytes,
      retained_count: (previous?.retained_count ?? 0) + 1,
    },
    command.retention,
  );
  db.prepare(
    `UPDATE session_streams SET active_epoch = ?, last_event_id = ?, last_ordinal = ?,
     retained_bytes = ?, retained_count = ?, requires_sort = ? WHERE ${keyWhere}`,
  ).run(
    epoch ?? previous?.active_epoch ?? null,
    unordered ? (previous?.last_event_id ?? null) : (event.id ?? previous?.last_event_id ?? null),
    ordinal,
    retained.retained_bytes,
    retained.retained_count,
    unordered ? 1 : (previous?.requires_sort ?? 0),
    ...key,
  );
  return { outcome: "committed", event };
}

export function executeEventJournal(
  db: DatabaseSync,
  workspace: string,
  sessionId: string,
  command: EventCommand,
): unknown {
  const key: Key = [workspace, sessionId];
  db.exec(readsEventJournal(command) ? "BEGIN" : "BEGIN IMMEDIATE");
  let result: unknown;
  try {
    switch (command.action) {
      case "publish":
        result = publish(db, key, command);
        // The cancellation CAS is the commit decision. A cancellation that wins
        // rolls back the event, cursor, retention and linked summary together.
        if (
          (result as EventPublishResult).outcome === "committed" &&
          command.guard &&
          Atomics.compareExchange(command.guard.decision, 0, 0, 2) !== 0
        ) {
          db.exec("ROLLBACK");
          return { outcome: "cancelled" } satisfies EventPublishResult;
        }
        break;
      case "replay":
        result = replay(db, key, command.cursor, command.limit);
        break;
      case "fence":
        result = stream(db, key)?.active_epoch ?? null;
        break;
      case "latest":
        result = stream(db, key)?.last_event_id ?? null;
        break;
      case "sequence":
        result = Number(
          db
            .prepare(
              `SELECT COALESCE(MAX(sequence), 0) AS seq FROM session_stream_epochs WHERE ${keyWhere}`,
            )
            .get(...key)!.seq,
        );
        break;
      case "addTurn":
        result = addTurn(db, key, command.turn);
        break;
      case "prepareTurn":
        db.prepare(
          `INSERT INTO turn_lifecycles
          (workspace_path, session_id, operation_id, turn_id, baseline_json) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (workspace_path, session_id, operation_id) DO NOTHING`,
        ).run(
          ...key,
          command.operationId,
          command.operationId,
          command.baseline === null ? null : JSON.stringify(command.baseline),
        );
        break;
      case "turnState":
        result = turnState(db, key, command.operationId);
        break;
      case "startTurn": {
        const current = turnState(db, key, command.operationId);
        if (!current || current.started || current.completed) break;
        const ordinal = reserveTurn(db, key, command.turnOrdinal);
        db.prepare(
          `UPDATE turn_lifecycles SET started = 1, turn_id = ?, turn_ordinal = ?
          WHERE ${keyWhere} AND operation_id = ?`,
        ).run(command.turnId ?? current.turnId, ordinal, ...key, command.operationId);
        break;
      }
      case "discardTurn":
        db.prepare(
          `DELETE FROM turn_lifecycles WHERE ${keyWhere} AND operation_id = ?
          AND started = 0 AND completed = 0`,
        ).run(...key, command.operationId);
        break;
      case "completeTurn":
        db.prepare(
          `UPDATE turn_lifecycles SET completed = 1, baseline_json = NULL
          WHERE ${keyWhere} AND operation_id = ?`,
        ).run(...key, command.operationId);
        break;
      case "nextTurn":
        result = nextTurn(db, key);
        break;
      case "turns":
        result = db
          .prepare(
            `SELECT turn_id, session_id, turn_ordinal, assistant_message_id, ended_at, items_json
            FROM turn_artifacts WHERE ${keyWhere} ORDER BY turn_ordinal`,
          )
          .all(...key)
          .map(({ items_json, ...row }) => ({ ...row, artifacts: JSON.parse(String(items_json)) }));
        break;
    }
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
