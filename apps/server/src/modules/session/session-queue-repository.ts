import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { sessionQueueSchema, type QueuedMessage, type SessionQueue } from "@pi-science/contracts";
import { withFileWriteLock, workspaceFile, writeJsonAtomic } from "../../storage/persistence.js";

/** Terminal entries stay readable after they settle so a refresh still shows
 *  what happened, but the document must not grow without bound. */
const TERMINAL_ENTRY_LIMIT = 20;
const MAX_UNCONFIRMED_RETRIES = 3;
const DISMISSED_ENTRY_LIMIT = 20;
const TERMINAL_STATUSES = new Set<QueuedMessage["status"]>(["dispatched", "cancelled"]);
/** A claim settles in milliseconds on the normal path, so an entry that stays
 *  `dispatching` for minutes belongs to a request that died mid-flight. The
 *  generous window only has to cover a slow worker turn, never a live claim. */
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

function sessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId, "utf8").digest("hex");
}

function emptyQueue(sessionId: string): SessionQueue {
  return {
    session_id: sessionId,
    paused: false,
    entries: [],
    updated_at: new Date().toISOString(),
  };
}

/** A dispatch that threw between the claim and the settle leaves its entry in
 *  `dispatching`, a state no other operation accepts. Reading recovers such an
 *  entry once its claim is old enough, and `stale_claim` records the reason. */
function recoverStaleClaims(
  doc: SessionQueue,
  now: number,
): { doc: SessionQueue; recovered: boolean } {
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
  return recovered
    ? { doc: { ...doc, entries, updated_at: timestamp }, recovered: true }
    : { doc, recovered: false };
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

/** Durable follow-up queue for one session. Every mutation runs under the
 *  workspace file lock and rewrites the document atomically, so a crash leaves
 *  either the previous state or the next one, never a half-written queue. */
export class SessionQueueRepository {
  file(cwd: string, sessionId: string): string {
    return workspaceFile(cwd, join("session-queue", `${sessionKey(sessionId)}.json`));
  }

  async read(cwd: string, sessionId: string, signal?: AbortSignal): Promise<SessionQueue> {
    const stored = await this.load(this.file(cwd, sessionId));
    if (!stored) return emptyQueue(sessionId);
    if (stored.session_id !== sessionId) throw new SyntaxError("Session queue identity mismatch");
    const normalised = recoverStaleClaims(stored, Date.now());
    if (normalised.recovered) await this.persistNormalisation(cwd, sessionId, signal);
    return trim(normalised.doc);
  }

  async enqueue(
    cwd: string,
    sessionId: string,
    input: { id: string; text: string },
  ): Promise<QueueEnqueueResult> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const existing = doc.entries.find((entry) => entry.id === input.id);
      if (existing) {
        // Replaying the same request ID is safe only with the same content; a
        // different body under a used ID is a client bug, not a new message.
        return existing.text === input.text
          ? { ok: true, created: false, entry: existing }
          : { ok: false, code: "conflict" };
      }
      const now = new Date().toISOString();
      const entry: QueuedMessage = {
        id: input.id,
        text: input.text,
        status: "queued",
        created_at: now,
        updated_at: now,
      };
      await writeJsonAtomic(
        file,
        trim({ ...doc, entries: [...doc.entries, entry], updated_at: now }),
      );
      return { ok: true, created: true, entry };
    });
  }

  async edit(
    cwd: string,
    sessionId: string,
    entryId: string,
    text: string,
  ): Promise<QueueEditResult> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const entry = doc.entries.find((candidate) => candidate.id === entryId);
      if (!entry) return { ok: false, code: "not_found" };
      if (entry.status !== "queued" || entry.delivery_mode)
        return { ok: false, code: "not_editable" };
      if (entry.text === text) return { ok: true, entry };
      const updated: QueuedMessage = {
        ...entry,
        delivery_id: randomUUID(),
        text,
        updated_at: new Date().toISOString(),
      };
      await this.replace(file, doc, updated);
      return { ok: true, entry: updated };
    });
  }

  async cancel(cwd: string, sessionId: string, entryId: string): Promise<QueueEditResult> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const entry = doc.entries.find((candidate) => candidate.id === entryId);
      if (!entry) return { ok: false, code: "not_found" };
      if (entry.status === "cancelled") return { ok: true, entry };
      if (entry.status === "indeterminate") {
        if (entry.dismissed_at) return { ok: true, entry };
        const updated = { ...entry, dismissed_at: new Date().toISOString() };
        await this.replace(file, doc, updated);
        return { ok: true, entry: updated };
      }
      if ((entry.status !== "queued" && entry.status !== "failed") || entry.delivery_mode)
        return { ok: false, code: "not_editable" };
      const updated: QueuedMessage = {
        ...entry,
        status: "cancelled",
        error_code: undefined,
        updated_at: new Date().toISOString(),
      };
      await this.replace(file, doc, updated);
      return { ok: true, entry: updated };
    });
  }

  /** A failed delivery can be attempted again: the entry returns to the queue
   *  with no error and the dispatcher claims it on the next read. */
  async retry(cwd: string, sessionId: string, entryId: string): Promise<QueueRetryResult> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const entry = doc.entries.find((candidate) => candidate.id === entryId);
      if (!entry) return { ok: false, code: "not_found" };
      if (entry.status !== "failed") return { ok: false, code: "not_retryable" };
      const updated: QueuedMessage = {
        ...entry,
        status: "queued",
        updated_at: new Date().toISOString(),
      };
      delete updated.error_code;
      await this.replace(file, doc, updated);
      return { ok: true, entry: updated };
    });
  }

  /** Claim the head of the queue for dispatch. The `dispatching` write lands
   *  before the agent command, so a crash mid-dispatch is visible afterwards. */
  async claimNext(
    cwd: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<ClaimedMessage | null> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      if (
        signal?.aborted ||
        doc.paused ||
        doc.entries.some((entry) => entry.status === "dispatching")
      )
        return null;
      const entry = doc.entries.find((candidate) => candidate.status === "queued");
      if (!entry) return null;
      const claimed: ClaimedMessage = {
        ...entry,
        status: "dispatching",
        claim_id: randomUUID(),
        attempt: (entry.attempt ?? 0) + 1,
        lease_until: Date.now() + STALE_CLAIM_MS,
        updated_at: new Date().toISOString(),
      };
      await this.replace(file, doc, claimed);
      return claimed;
    });
  }

  /** Claim one queued entry so the route can deliver it as a steer. The
   *  `dispatching` write lands before the agent command, so two dispatch
   *  requests for the same entry cannot both reach it. */
  async claimForSteer(cwd: string, sessionId: string, entryId: string): Promise<QueueClaimResult> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const entry = doc.entries.find((candidate) => candidate.id === entryId);
      if (!entry) return { ok: false, code: "not_found" };
      if (entry.status !== "queued") return { ok: false, code: "not_queued" };
      if (entry.delivery_mode === "prompt") return { ok: false, code: "prompt_delivery_pending" };
      const claimed: ClaimedMessage = {
        ...entry,
        status: "dispatching",
        delivery_mode: "steer",
        claim_id: randomUUID(),
        attempt: (entry.attempt ?? 0) + 1,
        lease_until: Date.now() + STALE_CLAIM_MS,
        updated_at: new Date().toISOString(),
      };
      await this.replace(file, doc, claimed);
      return { ok: true, entry: claimed };
    });
  }

  async recordUnavailablePrompt(
    cwd: string,
    sessionId: string,
    head: QueuedMessage,
    code: string,
    signal: AbortSignal,
  ): Promise<QueuedMessage | null> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const current = doc.entries.find(
        (candidate) => candidate.status === "queued" || candidate.status === "dispatching",
      );
      if (
        signal.aborted ||
        current?.id !== head.id ||
        current.status !== "queued" ||
        current.delivery_mode !== "prompt" ||
        current.claim_id !== head.claim_id ||
        current.attempt !== head.attempt ||
        current.unconfirmed_retries !== head.unconfirmed_retries
      )
        return null;
      const updated = this.unconfirmedRetry(current, code);
      await this.replace(file, doc, updated);
      return updated;
    });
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
      updated_at: new Date().toISOString(),
    };
  }

  async settle(
    cwd: string,
    sessionId: string,
    entryId: string,
    claimId: string,
    outcome: DispatchOutcome,
    signal?: AbortSignal,
  ): Promise<QueuedMessage | null> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const entry = doc.entries.find((candidate) => candidate.id === entryId);
      if (signal?.aborted || entry?.status !== "dispatching" || entry.claim_id !== claimId)
        return null;
      if (outcome.status === "retry_unconfirmed_prompt") {
        const updated = this.unconfirmedRetry(entry, outcome.error_code);
        await this.replace(file, doc, updated);
        return updated;
      }
      const updated: QueuedMessage = {
        ...entry,
        status: outcome.status,
        delivery_mode:
          "keepDeliveryMode" in outcome && outcome.keepDeliveryMode
            ? entry.delivery_mode
            : undefined,
        unconfirmed_retries:
          "keepDeliveryMode" in outcome && outcome.keepDeliveryMode
            ? entry.unconfirmed_retries
            : undefined,
        claim_id: undefined,
        lease_until: undefined,
        updated_at: new Date().toISOString(),
        ...(outcome.status === "dispatched" && outcome.delivered_message_id
          ? { delivered_message_id: outcome.delivered_message_id }
          : {}),
        ...("error_code" in outcome && outcome.error_code
          ? { error_code: outcome.error_code }
          : {}),
      };
      if (!("error_code" in outcome) || !outcome.error_code) delete updated.error_code;
      if (outcome.status !== "dispatched") delete updated.delivered_message_id;
      await this.replace(file, doc, updated);
      return updated;
    });
  }

  async beginPrompt(
    cwd: string,
    sessionId: string,
    entry: ClaimedMessage,
    signal: AbortSignal,
  ): Promise<boolean> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const current = doc.entries.find((candidate) => candidate.id === entry.id);
      if (
        signal.aborted ||
        current?.status !== "dispatching" ||
        current.claim_id !== entry.claim_id
      )
        return false;
      if (current.delivery_mode !== "prompt")
        await this.replace(file, doc, { ...current, delivery_mode: "prompt" });
      return true;
    });
  }

  async confirmDelivery(
    cwd: string,
    sessionId: string,
    entry: QueuedMessage,
    { signal, durableMessageId }: { signal?: AbortSignal; durableMessageId?: string } = {},
  ): Promise<void> {
    const file = this.file(cwd, sessionId);
    await withFileWriteLock(file, async () => {
      if (signal?.aborted) return;
      const doc = await this.readLocked(file, sessionId);
      const current = doc.entries.find((candidate) => candidate.id === entry.id);
      if (
        signal?.aborted ||
        current?.status !== "indeterminate" ||
        current.delivery_id !== entry.delivery_id ||
        current.delivery_mode !== entry.delivery_mode ||
        current.text !== entry.text
      )
        return;
      await this.replace(file, doc, {
        ...current,
        status: "dispatched",
        delivery_mode: undefined,
        unconfirmed_retries: undefined,
        error_code: undefined,
        ...(durableMessageId ? { delivered_message_id: durableMessageId } : {}),
        updated_at: new Date().toISOString(),
      });
    });
  }

  async resume(cwd: string, sessionId: string): Promise<SessionQueue> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const resumed: SessionQueue = {
        ...doc,
        paused: false,
        updated_at: new Date().toISOString(),
      };
      await writeJsonAtomic(file, resumed);
      return resumed;
    });
  }

  private async readLocked(file: string, sessionId: string): Promise<SessionQueue> {
    const stored = await this.load(file);
    if (!stored) return emptyQueue(sessionId);
    if (stored.session_id !== sessionId) throw new SyntaxError("Session queue identity mismatch");
    return trim(recoverStaleClaims(stored, Date.now()).doc);
  }

  private async persistNormalisation(
    cwd: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const file = this.file(cwd, sessionId);
    await withFileWriteLock(file, async () => {
      const stored = await this.load(file);
      if (signal?.aborted || !stored || stored.session_id !== sessionId) return;
      const current = recoverStaleClaims(stored, Date.now());
      if (current.recovered) await writeJsonAtomic(file, trim(current.doc));
    });
  }

  private async load(file: string): Promise<SessionQueue | null> {
    try {
      const stored = JSON.parse(await readFile(file, "utf8")) as SessionQueue | null;
      const parsed = sessionQueueSchema.safeParse(stored);
      if (!parsed.success) throw new SyntaxError("Invalid session queue document");
      return parsed.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async pendingSessions(cwd: string): Promise<string[]> {
    const directory = workspaceFile(cwd, "session-queue");
    const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const sessions: string[] = [];
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const doc = await this.load(join(directory, file)).catch((error) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (
        doc?.entries.some(
          (entry) =>
            (entry.status === "indeterminate" && !entry.dismissed_at) ||
            (!doc.paused && (entry.status === "queued" || entry.status === "dispatching")),
        )
      ) {
        sessions.push(doc.session_id);
      }
    }
    return sessions;
  }

  async withClaim<T>(
    cwd: string,
    sessionId: string,
    claim: ClaimedMessage,
    operation: () => Promise<T>,
  ): Promise<T | null> {
    const file = this.file(cwd, sessionId);
    return withFileWriteLock(file, async () => {
      const doc = await this.readLocked(file, sessionId);
      const entry = doc.entries.find((candidate) => candidate.id === claim.id);
      if (entry?.status !== "dispatching" || entry.claim_id !== claim.claim_id) return null;
      return operation();
    });
  }

  async withLease<T>(
    cwd: string,
    sessionId: string,
    claim: ClaimedMessage,
    operation: () => Promise<T>,
    onError: (error: unknown) => void,
    signal?: AbortSignal,
  ): Promise<T | null> {
    const file = this.file(cwd, sessionId);
    const renew = () =>
      withFileWriteLock(file, async () => {
        if (signal?.aborted) return false;
        const doc = await this.readLocked(file, sessionId);
        const entry = doc.entries.find((candidate) => candidate.id === claim.id);
        if (entry?.status !== "dispatching" || entry.claim_id !== claim.claim_id) return false;
        await this.replace(file, doc, { ...entry, lease_until: Date.now() + STALE_CLAIM_MS });
        return true;
      });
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

  private async replace(file: string, doc: SessionQueue, entry: QueuedMessage): Promise<void> {
    await writeJsonAtomic(
      file,
      trim({
        ...doc,
        entries: doc.entries.map((candidate) => (candidate.id === entry.id ? entry : candidate)),
        updated_at: entry.updated_at,
      }),
    );
  }
}
