import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sessionQueueSchema, type SessionQueue, type QueuedMessage } from "@pi-science/contracts";
import {
  STALE_CLAIM_MS,
  type ClaimedMessage,
  type DispatchOutcome,
  type QueueCommand,
  type QueueClaimResult,
  type QueueEditResult,
  type QueueEnqueueResult,
  type QueueRetryResult,
} from "../../modules/session/session-queue-command.js";

/** Terminal entries stay readable after they settle so a refresh still shows
 *  what happened, but the document must not grow without bound. */
const TERMINAL_ENTRY_LIMIT = 20;
const MAX_UNCONFIRMED_RETRIES = 3;
const DISMISSED_ENTRY_LIMIT = 20;
const TERMINAL_STATUSES = new Set<QueuedMessage["status"]>(["dispatched", "cancelled"]);
function emptyQueue(sessionId: string, now: number): SessionQueue {
  return {
    session_id: sessionId,
    paused: false,
    entries: [],
    updated_at: new Date(now).toISOString(),
  };
}

/** A dispatch that threw between the claim and the settle leaves its entry in
 *  `dispatching`, a state no other operation accepts. Reading recovers such an
 *  entry once its claim is old enough, and `stale_claim` records the reason. */
function recoverStaleClaims(doc: SessionQueue, now: number): SessionQueue {
  const timestamp = new Date(now).toISOString();
  let recovered = false;
  const entries = doc.entries.map((entry) => {
    if (entry.status !== "dispatching") return entry;
    const claimedAt = Date.parse(entry.updated_at);
    if (now < (entry.lease_until ?? claimedAt + STALE_CLAIM_MS)) return entry;
    recovered = true;
    return {
      ...entry,
      status: "queued" as const,
      error_code: "stale_claim",
      claim_id: undefined,
      lease_until: undefined,
      updated_at: timestamp,
    };
  });
  return recovered ? { ...doc, entries, updated_at: timestamp } : doc;
}

function trim(doc: SessionQueue): SessionQueue {
  const terminal = doc.entries.filter((entry) => TERMINAL_STATUSES.has(entry.status));
  const dismissed = doc.entries
    .filter((entry) => entry.status === "indeterminate" && entry.dismissed_at)
    .sort((left, right) => left.dismissed_at!.localeCompare(right.dismissed_at!));
  const drop = new Set(
    [
      ...terminal.slice(0, Math.max(0, terminal.length - TERMINAL_ENTRY_LIMIT)),
      ...dismissed.slice(0, Math.max(0, dismissed.length - DISMISSED_ENTRY_LIMIT)),
    ].map((entry) => entry.id),
  );
  return drop.size ? { ...doc, entries: doc.entries.filter((entry) => !drop.has(entry.id)) } : doc;
}

export function executeQueue(database: DatabaseSync, command: QueueCommand): unknown {
  database.exec("BEGIN IMMEDIATE");
  try {
    const transaction = new QueueTransaction(database, command);
    const value = transaction.execute();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original SQLite failure.
    }
    throw error;
  }
}

class QueueTransaction {
  private readonly key: [string, string];
  private readonly stored: SessionQueue;
  private readonly doc: SessionQueue;
  private readonly ordinals = new Map<string, number>();
  private readonly now = Date.now();

  constructor(
    private readonly database: DatabaseSync,
    private readonly command: QueueCommand,
  ) {
    this.key = [command.workspace, command.sessionId];
    const state = database
      .prepare(
        "SELECT paused, updated_at FROM session_queue_state WHERE workspace_path = ? AND session_id = ?",
      )
      .get(...this.key);
    this.stored = state
      ? sessionQueueSchema.parse({
          session_id: command.sessionId,
          paused: state.paused === 1,
          updated_at: state.updated_at,
          entries: database
            .prepare(
              "SELECT entry_id, ordinal, payload_json FROM session_queue_entries WHERE workspace_path = ? AND session_id = ? ORDER BY ordinal",
            )
            .all(...this.key)
            .map((row) => {
              this.ordinals.set(String(row.entry_id), Number(row.ordinal));
              return JSON.parse(String(row.payload_json));
            }),
        })
      : emptyQueue(command.sessionId, this.now);
    this.doc = trim(recoverStaleClaims(this.stored, this.now));
  }

  private get aborted(): boolean {
    return this.command.abort !== undefined && Atomics.load(this.command.abort, 0) !== 0;
  }

  execute(): unknown {
    const operation = this.command.operation;
    switch (operation.type) {
      case "read":
        if (!this.aborted && this.stored !== this.doc) this.save(this.doc);
        return this.doc;
      case "enqueue":
        return this.enqueue(operation.input);
      case "edit":
        return this.edit(operation.entryId, operation.text);
      case "cancel":
        return this.cancel(operation.entryId);
      case "retry":
        return this.retry(operation.entryId);
      case "claimNext":
        return this.claimNext();
      case "claimForSteer":
        return this.claimForSteer(operation.entryId);
      case "recordUnavailablePrompt":
        return this.recordUnavailablePrompt(operation.head, operation.code);
      case "settle":
        return this.settle(operation.entryId, operation.claimId, operation.outcome);
      case "beginPrompt":
        return this.beginPrompt(operation.entry);
      case "confirmDelivery":
        return this.confirmDelivery(operation.entry, operation.durableMessageId);
      case "resume":
        return this.resume();
      case "hasClaim":
        return this.currentClaim(operation.entry) !== undefined;
      case "renew": {
        const entry = this.currentClaim(operation.entry);
        if (!entry || this.aborted) return false;
        this.replace(this.doc, { ...entry, lease_until: this.now + STALE_CLAIM_MS });
        return true;
      }
    }
  }

  private currentClaim(claim: ClaimedMessage) {
    const entry = this.doc.entries.find((candidate) => candidate.id === claim.id);
    return entry?.status === "dispatching" && entry.claim_id === claim.claim_id ? entry : undefined;
  }

  enqueue(input: { id: string; text: string }): QueueEnqueueResult {
    const doc = this.doc;
    const existing = doc.entries.find((entry) => entry.id === input.id);
    if (existing) {
      // Replaying the same request ID is safe only with the same content; a
      // different body under a used ID is a client bug, not a new message.
      return existing.text === input.text
        ? { ok: true, created: false, entry: existing }
        : { ok: false, code: "conflict" };
    }
    const now = new Date(this.now).toISOString();
    const entry: QueuedMessage = {
      id: input.id,
      text: input.text,
      status: "queued",
      created_at: now,
      updated_at: now,
    };
    this.save(trim({ ...doc, entries: [...doc.entries, entry], updated_at: now }));
    return { ok: true, created: true, entry };
  }

  edit(entryId: string, text: string): QueueEditResult {
    const doc = this.doc;
    const entry = doc.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return { ok: false, code: "not_found" };
    if (entry.status !== "queued" || entry.delivery_mode)
      return { ok: false, code: "not_editable" };
    if (entry.text === text) return { ok: true, entry };
    const updated: QueuedMessage = {
      ...entry,
      delivery_id: randomUUID(),
      text,
      updated_at: new Date(this.now).toISOString(),
    };
    this.replace(doc, updated);
    return { ok: true, entry: updated };
  }

  cancel(entryId: string): QueueEditResult {
    const doc = this.doc;
    const entry = doc.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return { ok: false, code: "not_found" };
    if (entry.status === "cancelled") return { ok: true, entry };
    if (entry.status === "indeterminate") {
      if (entry.dismissed_at) return { ok: true, entry };
      const updated = { ...entry, dismissed_at: new Date(this.now).toISOString() };
      this.replace(doc, updated);
      return { ok: true, entry: updated };
    }
    if ((entry.status !== "queued" && entry.status !== "failed") || entry.delivery_mode)
      return { ok: false, code: "not_editable" };
    const updated: QueuedMessage = {
      ...entry,
      status: "cancelled",
      error_code: undefined,
      updated_at: new Date(this.now).toISOString(),
    };
    this.replace(doc, updated);
    return { ok: true, entry: updated };
  }

  /** A failed delivery can be attempted again: the entry returns to the queue
   *  with no error and the dispatcher claims it on the next read. */
  retry(entryId: string): QueueRetryResult {
    const doc = this.doc;
    const entry = doc.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return { ok: false, code: "not_found" };
    if (entry.status !== "failed") return { ok: false, code: "not_retryable" };
    const updated: QueuedMessage = {
      ...entry,
      status: "queued",
      updated_at: new Date(this.now).toISOString(),
    };
    delete updated.error_code;
    this.replace(doc, updated);
    return { ok: true, entry: updated };
  }

  /** Claim the head of the queue for dispatch. The `dispatching` write lands
   *  before the agent command, so a crash mid-dispatch is visible afterwards. */
  claimNext(): ClaimedMessage | null {
    const doc = this.doc;
    if (this.aborted || doc.paused || doc.entries.some((entry) => entry.status === "dispatching"))
      return null;
    const entry = doc.entries.find((candidate) => candidate.status === "queued");
    if (!entry) return null;
    const claimed: ClaimedMessage = {
      ...entry,
      status: "dispatching",
      claim_id: randomUUID(),
      attempt: (entry.attempt ?? 0) + 1,
      lease_until: this.now + STALE_CLAIM_MS,
      updated_at: new Date(this.now).toISOString(),
    };
    this.replace(doc, claimed);
    return claimed;
  }

  /** Claim one queued entry so the route can deliver it as a steer. The
   *  `dispatching` write lands before the agent command, so two dispatch
   *  requests for the same entry cannot both reach it. */
  claimForSteer(entryId: string): QueueClaimResult {
    const doc = this.doc;
    const entry = doc.entries.find((candidate) => candidate.id === entryId);
    if (!entry) return { ok: false, code: "not_found" };
    if (entry.status !== "queued" || doc.entries.some((item) => item.status === "dispatching"))
      return { ok: false, code: "not_queued" };
    if (entry.delivery_mode === "prompt") return { ok: false, code: "prompt_delivery_pending" };
    const claimed: ClaimedMessage = {
      ...entry,
      status: "dispatching",
      delivery_mode: "steer",
      claim_id: randomUUID(),
      attempt: (entry.attempt ?? 0) + 1,
      lease_until: this.now + STALE_CLAIM_MS,
      updated_at: new Date(this.now).toISOString(),
    };
    this.replace(doc, claimed);
    return { ok: true, entry: claimed };
  }

  recordUnavailablePrompt(head: QueuedMessage, code: string): QueuedMessage | null {
    const doc = this.doc;
    const current = doc.entries.find(
      (candidate) => candidate.status === "queued" || candidate.status === "dispatching",
    );
    if (
      this.aborted ||
      current?.id !== head.id ||
      current.status !== "queued" ||
      current.delivery_mode !== "prompt" ||
      current.claim_id !== head.claim_id ||
      current.attempt !== head.attempt ||
      current.unconfirmed_retries !== head.unconfirmed_retries
    )
      return null;
    const updated = this.unconfirmedRetry(current, code);
    this.replace(doc, updated);
    return updated;
  }

  private unconfirmedRetry(entry: QueuedMessage, code: string): QueuedMessage {
    const retries = (entry.unconfirmed_retries ?? 0) + 1;
    return {
      ...entry,
      status: retries >= MAX_UNCONFIRMED_RETRIES ? "indeterminate" : "queued",
      unconfirmed_retries: retries,
      error_code: code,
      claim_id: undefined,
      lease_until: undefined,
      updated_at: new Date(this.now).toISOString(),
    };
  }

  settle(entryId: string, claimId: string, outcome: DispatchOutcome): QueuedMessage | null {
    const doc = this.doc;
    const entry = doc.entries.find((candidate) => candidate.id === entryId);
    if (this.aborted || entry?.status !== "dispatching" || entry.claim_id !== claimId) return null;
    if (outcome.status === "retry_unconfirmed_prompt") {
      const updated = this.unconfirmedRetry(entry, outcome.error_code);
      this.replace(doc, updated);
      return updated;
    }
    const updated: QueuedMessage = {
      ...entry,
      status: outcome.status,
      delivery_mode:
        "keepDeliveryMode" in outcome && outcome.keepDeliveryMode ? entry.delivery_mode : undefined,
      unconfirmed_retries:
        "keepDeliveryMode" in outcome && outcome.keepDeliveryMode
          ? entry.unconfirmed_retries
          : undefined,
      claim_id: undefined,
      lease_until: undefined,
      updated_at: new Date(this.now).toISOString(),
      ...(outcome.status === "dispatched" && outcome.delivered_message_id
        ? { delivered_message_id: outcome.delivered_message_id }
        : {}),
      ...("error_code" in outcome && outcome.error_code ? { error_code: outcome.error_code } : {}),
    };
    if (!("error_code" in outcome) || !outcome.error_code) delete updated.error_code;
    if (outcome.status !== "dispatched") delete updated.delivered_message_id;
    this.replace(doc, updated);
    return updated;
  }

  beginPrompt(entry: ClaimedMessage): boolean {
    const doc = this.doc;
    const current = doc.entries.find((candidate) => candidate.id === entry.id);
    if (this.aborted || current?.status !== "dispatching" || current.claim_id !== entry.claim_id)
      return false;
    if (current.delivery_mode !== "prompt")
      this.replace(doc, { ...current, delivery_mode: "prompt" });
    return true;
  }

  confirmDelivery(entry: QueuedMessage, durableMessageId?: string): void {
    if (this.aborted) return;
    const doc = this.doc;
    const current = doc.entries.find((candidate) => candidate.id === entry.id);
    if (
      this.aborted ||
      current?.status !== "indeterminate" ||
      current.delivery_id !== entry.delivery_id ||
      current.delivery_mode !== entry.delivery_mode ||
      current.text !== entry.text
    )
      return;
    this.replace(doc, {
      ...current,
      status: "dispatched",
      delivery_mode: undefined,
      unconfirmed_retries: undefined,
      error_code: undefined,
      ...(durableMessageId ? { delivered_message_id: durableMessageId } : {}),
      updated_at: new Date(this.now).toISOString(),
    });
  }

  resume(): SessionQueue {
    const doc = this.doc;
    const resumed: SessionQueue = {
      ...doc,
      paused: false,
      updated_at: new Date(this.now).toISOString(),
    };
    this.save(resumed);
    return resumed;
  }

  private replace(doc: SessionQueue, entry: QueuedMessage): void {
    this.save(
      trim({
        ...doc,
        entries: doc.entries.map((candidate) => (candidate.id === entry.id ? entry : candidate)),
        updated_at: entry.updated_at,
      }),
    );
  }

  private save(doc: SessionQueue): void {
    const pending = doc.entries.some(
      (entry) =>
        (entry.status === "indeterminate" && !entry.dismissed_at) ||
        (!doc.paused && (entry.status === "queued" || entry.status === "dispatching")),
    );
    this.database
      .prepare(
        `
      INSERT INTO session_queue_state VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_path, session_id) DO UPDATE SET
        paused = excluded.paused, pending = excluded.pending, updated_at = excluded.updated_at
    `,
      )
      .run(...this.key, Number(doc.paused), Number(pending), doc.updated_at);

    const remaining = new Set(doc.entries.map((entry) => entry.id));
    const previous = new Map(this.stored.entries.map((entry) => [entry.id, entry]));
    let nextOrdinal = [...this.ordinals.values()].reduce(
      (next, ordinal) => Math.max(next, ordinal + 1),
      0,
    );
    const remove = this.database.prepare(
      "DELETE FROM session_queue_entries WHERE workspace_path = ? AND session_id = ? AND entry_id = ?",
    );
    for (const entry of this.stored.entries) {
      if (!remaining.has(entry.id)) remove.run(...this.key, entry.id);
    }
    // Trim and lease recovery can release an active index slot before another row claims it.
    const write = this.database.prepare(`
      INSERT INTO session_queue_entries(workspace_path, session_id, entry_id, ordinal, payload_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (workspace_path, session_id, entry_id) DO UPDATE SET
        ordinal = excluded.ordinal, payload_json = excluded.payload_json
    `);
    const changed = doc.entries
      .filter((entry) => previous.get(entry.id) !== entry)
      .map((entry) => ({ entry, ordinal: this.ordinals.get(entry.id) ?? nextOrdinal++ }));
    for (const { entry, ordinal } of changed) {
      if (entry.status !== "dispatching")
        write.run(...this.key, entry.id, ordinal, JSON.stringify(entry));
    }
    for (const { entry, ordinal } of changed) {
      if (entry.status === "dispatching")
        write.run(...this.key, entry.id, ordinal, JSON.stringify(entry));
    }
  }
}
