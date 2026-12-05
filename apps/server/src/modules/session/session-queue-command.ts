import type { QueuedMessage } from "@pi-science/contracts";

export const STALE_CLAIM_MS = 5 * 60 * 1000;

export type QueueEditResult =
  | { ok: true; entry: QueuedMessage }
  | { ok: false; code: "not_found" | "not_editable" };

export type QueueEnqueueResult =
  | { ok: true; created: boolean; entry: QueuedMessage }
  | { ok: false; code: "conflict" };

export type ClaimedMessage = QueuedMessage & { claim_id: string };

export type QueueClaimResult =
  | { ok: true; entry: ClaimedMessage }
  | { ok: false; code: "not_found" | "not_queued" | "prompt_delivery_pending" };

export type QueueRetryResult =
  | { ok: true; entry: QueuedMessage }
  | { ok: false; code: "not_found" | "not_retryable" };

export type DispatchOutcome =
  | { status: "dispatched"; delivered_message_id?: string; error_code?: string }
  | { status: "failed"; error_code: string }
  | { status: "queued" | "indeterminate"; error_code?: string; keepDeliveryMode?: boolean }
  | { status: "retry_unconfirmed_prompt"; error_code: string };

export type QueueOperation =
  | { type: "read" | "claimNext" | "resume" }
  | { type: "enqueue"; input: { id: string; text: string } }
  | { type: "edit"; entryId: string; text: string }
  | { type: "cancel" | "retry" | "claimForSteer"; entryId: string }
  | { type: "recordUnavailablePrompt"; head: QueuedMessage; code: string }
  | { type: "settle"; entryId: string; claimId: string; outcome: DispatchOutcome }
  | { type: "beginPrompt" | "hasClaim" | "renew"; entry: ClaimedMessage }
  | { type: "confirmDelivery"; entry: QueuedMessage; durableMessageId?: string };

export interface QueueCommand {
  workspace: string;
  sessionId: string;
  operation: QueueOperation;
  /** Shared with the Server so aborts while queued in IPC are visible to the writer. */
  abort?: Int32Array;
}
