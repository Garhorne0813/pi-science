import type { QueuedMessage, SessionQueue } from "@pi-science/contracts";
import { STALE_CLAIM_MS } from "./session-queue-command.js";

/** Terminal entries stay readable after they settle so a refresh still shows
 *  what happened, but the document must not grow without bound. */
const TERMINAL_ENTRY_LIMIT = 20;
const DISMISSED_ENTRY_LIMIT = 20;
const TERMINAL_STATUSES = new Set<QueuedMessage["status"]>(["dispatched", "cancelled"]);
export function emptyQueue(sessionId: string, now: number): SessionQueue {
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

export function trimQueue(doc: SessionQueue): SessionQueue {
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

export function normalizeQueue(doc: SessionQueue, now: number): SessionQueue {
  return trimQueue(recoverStaleClaims(doc, now));
}
