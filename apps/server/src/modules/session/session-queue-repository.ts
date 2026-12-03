import { emptyQueue, normalizeQueue } from "./session-queue-snapshot.js";
import { sessionQueueSchema, type QueuedMessage, type SessionQueue } from "@pi-science/contracts";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import {
  STALE_CLAIM_MS,
  type ClaimedMessage,
  type DispatchOutcome,
  type QueueClaimResult,
  type QueueEditResult,
  type QueueEnqueueResult,
  type QueueOperation,
  type QueueRetryResult,
} from "./session-queue-command.js";

export {
  STALE_CLAIM_MS,
  type ClaimedMessage,
  type DispatchOutcome,
  type QueueClaimResult,
  type QueueEditResult,
  type QueueEnqueueResult,
  type QueueRetryResult,
} from "./session-queue-command.js";

/** Session-scoped commands commit on the Server's writer before the caller sends work to an Agent. */
export class SessionQueueRepository {
  constructor(private readonly store: SqliteStateStore) {}

  private run<T>(
    cwd: string,
    sessionId: string,
    operation: QueueOperation,
    signal?: AbortSignal,
  ): Promise<T> {
    const workspace = workspaceIdentity(cwd);
    return this.store.serializedBounded(
      this.lockKey(workspace, sessionId),
      { workspace, sessionId, operation },
      () => this.submit(workspace, sessionId, operation, signal),
    );
  }

  private lockKey(workspace: string, sessionId: string): string {
    return `session-queue:${JSON.stringify([workspace, sessionId])}`;
  }

  private async submit<T>(
    workspace: string,
    sessionId: string,
    operation: QueueOperation,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!signal) return this.store.queue({ workspace, sessionId, operation });
    const abort = new Int32Array(new SharedArrayBuffer(4));
    const cancel = () => Atomics.store(abort, 0, 1);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      return await this.store.queue({ workspace, sessionId, operation, abort });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  async read(cwd: string, sessionId: string, signal?: AbortSignal): Promise<SessionQueue> {
    const workspace = workspaceIdentity(cwd);
    const row = await this.store.get<{ paused: number; updated_at: string; entries: string }>(
      `
      SELECT paused, updated_at, (
        SELECT json_group_array(json(payload_json) ORDER BY ordinal)
        FROM session_queue_entries WHERE workspace_path = ? AND session_id = ?
      ) AS entries
      FROM session_queue_state WHERE workspace_path = ? AND session_id = ?
    `,
      [workspace, sessionId, workspace, sessionId],
    );
    const now = Date.now();
    if (!row) return emptyQueue(sessionId, now);
    const snapshot = sessionQueueSchema.parse({
      session_id: sessionId,
      paused: row.paused === 1,
      updated_at: row.updated_at,
      entries: JSON.parse(row.entries),
    });
    const normalized = normalizeQueue(snapshot, now);
    if (normalized === snapshot || signal?.aborted) return normalized;
    return this.run(cwd, sessionId, { type: "read" }, signal);
  }

  enqueue(
    cwd: string,
    sessionId: string,
    input: { id: string; text: string },
  ): Promise<QueueEnqueueResult> {
    return this.run(cwd, sessionId, { type: "enqueue", input });
  }

  edit(cwd: string, sessionId: string, entryId: string, text: string): Promise<QueueEditResult> {
    return this.run(cwd, sessionId, { type: "edit", entryId, text });
  }

  cancel(cwd: string, sessionId: string, entryId: string): Promise<QueueEditResult> {
    return this.run(cwd, sessionId, { type: "cancel", entryId });
  }

  retry(cwd: string, sessionId: string, entryId: string): Promise<QueueRetryResult> {
    return this.run(cwd, sessionId, { type: "retry", entryId });
  }

  claimNext(cwd: string, sessionId: string, signal?: AbortSignal): Promise<ClaimedMessage | null> {
    return this.run(cwd, sessionId, { type: "claimNext" }, signal);
  }

  claimForSteer(cwd: string, sessionId: string, entryId: string): Promise<QueueClaimResult> {
    return this.run(cwd, sessionId, { type: "claimForSteer", entryId });
  }

  recordUnavailablePrompt(
    cwd: string,
    sessionId: string,
    head: QueuedMessage,
    code: string,
    signal: AbortSignal,
  ): Promise<QueuedMessage | null> {
    return this.run(cwd, sessionId, { type: "recordUnavailablePrompt", head, code }, signal);
  }

  settle(
    cwd: string,
    sessionId: string,
    entryId: string,
    claimId: string,
    outcome: DispatchOutcome,
    signal?: AbortSignal,
  ): Promise<QueuedMessage | null> {
    return this.run(cwd, sessionId, { type: "settle", entryId, claimId, outcome }, signal);
  }

  beginPrompt(
    cwd: string,
    sessionId: string,
    entry: ClaimedMessage,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.run(cwd, sessionId, { type: "beginPrompt", entry }, signal);
  }

  confirmDelivery(
    cwd: string,
    sessionId: string,
    entry: QueuedMessage,
    { signal, durableMessageId }: { signal?: AbortSignal; durableMessageId?: string } = {},
  ): Promise<void> {
    return this.run(cwd, sessionId, { type: "confirmDelivery", entry, durableMessageId }, signal);
  }

  resume(cwd: string, sessionId: string): Promise<SessionQueue> {
    return this.run(cwd, sessionId, { type: "resume" });
  }

  async pendingSessions(cwd: string): Promise<string[]> {
    const rows = await this.store.all<{ session_id: string }>(
      "SELECT session_id FROM session_queue_state WHERE workspace_path = ? AND pending = 1 ORDER BY session_id",
      [workspaceIdentity(cwd)],
    );
    return rows.map(({ session_id }) => session_id);
  }

  async withClaim<T>(
    cwd: string,
    sessionId: string,
    claim: ClaimedMessage,
    operation: () => Promise<T>,
  ): Promise<T | null> {
    const workspace = workspaceIdentity(cwd);
    // Keep the Server's same-session handoff barrier without holding a SQLite transaction over IPC.
    return this.store.serializedBounded(
      this.lockKey(workspace, sessionId),
      { workspace, sessionId, claim },
      async () => {
        if (!(await this.submit<boolean>(workspace, sessionId, { type: "hasClaim", entry: claim })))
          return null;
        return operation();
      },
    );
  }

  async withLease<T>(
    cwd: string,
    sessionId: string,
    claim: ClaimedMessage,
    operation: () => Promise<T>,
    onError: (error: unknown) => void,
    signal?: AbortSignal,
  ): Promise<T | null> {
    const renew = () => this.run<boolean>(cwd, sessionId, { type: "renew", entry: claim }, signal);
    if (!(await renew()) || signal?.aborted) return null;
    let renewal: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (renewal || signal?.aborted) return;
      renewal = renew()
        .then((valid) => {
          if (!valid) clearInterval(timer);
        })
        .catch(onError)
        .finally(() => {
          renewal = undefined;
        });
    }, STALE_CLAIM_MS / 3);
    timer.unref();
    const cancel = () => clearInterval(timer);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await operation();
    } finally {
      cancel();
      signal?.removeEventListener("abort", cancel);
      await renewal;
    }
  }
}
