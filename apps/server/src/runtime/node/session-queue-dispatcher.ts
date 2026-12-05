import type { QueuedMessage } from "@pi-science/contracts";
import {
  type DispatchOutcome,
  type ClaimedMessage,
  SessionQueueRepository,
} from "../../modules/session/session-queue-repository.js";

import { isPromptDeliveryIndeterminate } from "./prompt-request-repository.js";
import { SteerRequestLedger } from "./steer-request-ledger.js";

export interface QueueSessionFacts {
  is_streaming?: boolean;
  is_compacting?: boolean;
  pending_message_count?: number;
}

export interface QueueSessionFailure {
  failure: string;
  code?: string;
}

const RECONCILE_DELAY = [1_000, 5_000, 20_000, 60_000] as const;
const MAX_RECONCILE_IN_FLIGHT = 4;

export interface QueueDispatchSessions {
  hasLiveSession?(sessionId: string, cwd: string): boolean | Promise<boolean>;
  state(
    sessionId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<QueueSessionFacts | QueueSessionFailure>;
  command(
    sessionId: string,
    cwd: string,
    type: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; code?: string; data?: unknown }>;
}

/** Outcomes that mean "not now" rather than "this entry is broken". The worker
 *  is still busy or a permission barrier is mid-flight, so the entry goes back
 *  to the head of the queue and the next tick tries again. */
const RETRYABLE = new Set([
  "busy",
  "session_busy",
  "runtime_busy",
  "not_ready",
  "worker_unavailable",
  "approval_revision_conflict",
  "permission_transition_failed",
  "runtime_evicted",
  "runtime_capacity_exceeded",
  "agent_turn_capacity_exceeded",
]);

export type DispatchTick =
  | "empty"
  | "paused"
  | "busy"
  | "unknown_session"
  | "indeterminate"
  | "dispatched"
  | "requeued"
  | "failed";

/** Drains one session's follow-up queue. The authoritative session state is the
 *  gate: a queued message is handed to the agent only once the previous turn has
 *  actually finished, so an approval or questionnaire wait is never bypassed. */
export class SessionQueueDispatcher {
  private readonly timers = new Map<
    string,
    { handle: ReturnType<typeof setTimeout>; deadline: number }
  >();
  private stopped = false;
  private readonly shutdown = new AbortController();
  private readonly failures = new Map<string, number>();
  private readonly wakeups = new Set<string>();
  private readonly reconciliation = new Map<string, Map<string, { count: number; next: number }>>();
  private reconciling = 0;
  private readonly ticking = new Map<string, { sessionId: string; entryId?: string }>();

  constructor(
    private readonly sessions: QueueDispatchSessions,
    private readonly queue: SessionQueueRepository,
    private readonly intervalMs = 400,
    private readonly log: (fields: Record<string, unknown>, message: string) => void = () => {},
    private readonly steers = new SteerRequestLedger(),
  ) {}

  /** Schedule a drain soon, then keep polling while the queue still has work. */
  kick(
    cwd: string,
    sessionId: string,
    options: { immediate?: boolean; delay?: number } = {},
  ): void {
    const key = `${cwd}\u0000${sessionId}`;
    if (this.stopped) return;
    if (options.immediate && this.ticking.has(key)) {
      this.wakeups.add(key);
      return;
    }
    const delay = options.immediate ? 0 : (options.delay ?? this.intervalMs);
    const deadline = performance.now() + delay;
    const scheduled = this.timers.get(key);
    if (scheduled) {
      if (scheduled.deadline <= deadline) return;
      clearTimeout(scheduled.handle);
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (this.ticking.has(key)) {
        this.wakeups.add(key);
        return;
      }
      void this.tick(cwd, sessionId).catch((error: unknown) => {
        const code =
          error instanceof SyntaxError
            ? "invalid_queue_state"
            : ((error as NodeJS.ErrnoException)?.code ?? "queue_tick_failed");
        this.log({ sessionId, code }, "Queue dispatch failed");
        if (code !== "ENOSPC" && code !== "invalid_queue_state") this.retry(cwd, sessionId, key);
      });
    }, delay);
    timer.unref?.();
    this.timers.set(key, { handle: timer, deadline });
  }

  stop(): void {
    this.stopped = true;
    this.shutdown.abort();
    this.failures.clear();
    this.wakeups.clear();
    this.reconciliation.clear();
    for (const timer of this.timers.values()) clearTimeout(timer.handle);
    this.timers.clear();
  }

  async stopAndDrain(
    timeoutMs = 2_000,
  ): Promise<{ drained: boolean; pending: Array<{ sessionId: string; entryId?: string }> }> {
    this.stop();
    const deadline = Date.now() + timeoutMs;
    while (this.ticking.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const pending = [...this.ticking.values()];
    return { drained: pending.length === 0, pending };
  }

  private retry(cwd: string, sessionId: string, key: string): void {
    if (this.stopped) return;
    const failures = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, failures);
    const delay = Math.min(30_000, this.intervalMs * 2 ** Math.min(failures, 16));
    this.kick(cwd, sessionId, { delay: delay * (0.75 + Math.random() * 0.25) });
  }

  async tick(cwd: string, sessionId: string): Promise<DispatchTick> {
    const key = `${cwd}\u0000${sessionId}`;
    if (this.stopped) return "paused";
    if (this.ticking.has(key)) return "busy";
    const active: { sessionId: string; entryId?: string } = { sessionId };
    this.ticking.set(key, active);
    try {
      const queue = await this.queue.read(cwd, sessionId, this.shutdown.signal);
      if (this.stopped) return "paused";
      await this.reconcileQueue(cwd, sessionId, key, queue.entries, active);
      if (this.stopped) return "paused";
      const steer = queue.entries.find(
        (entry) => entry.status === "dispatching" && entry.delivery_mode === "steer",
      );
      if (steer?.claim_id) {
        active.entryId = steer.id;
        const receipt = await this.steers.lookup(
          cwd,
          sessionId,
          steer.delivery_id ?? steer.id,
          steer.text,
        );
        if (receipt && !("conflict" in receipt) && receipt.status === "accepted") {
          // The durable receipt is authoritative. Repair the queue without contacting the Worker.
          const settled = await this.queue.settle(
            cwd,
            sessionId,
            steer.id,
            steer.claim_id,
            {
              status: "dispatched",
            },
            this.shutdown.signal,
          );
          this.kick(cwd, sessionId);
          return settled ? "dispatched" : "busy";
        }
      }
      if (queue.paused) return "paused";
      const head = queue.entries.find(
        (entry) => entry.status === "queued" || entry.status === "dispatching",
      );
      if (!head) {
        this.failures.delete(key);
        return "empty";
      }
      if (queue.entries.some((entry) => entry.status === "dispatching")) {
        this.kick(cwd, sessionId);
        return "busy";
      }

      active.entryId = head.id;
      const state = await this.sessions
        .state(sessionId, cwd, this.shutdown.signal)
        .catch((error: unknown) => ({ failure: String(error), code: "state_failed" }));
      if (this.stopped) return "paused";
      if ("failure" in state) {
        const code = state.code ?? "state_failed";
        this.log(
          { sessionId, entryId: head.id, attempt: head.attempt ?? 0, code },
          "Queue session state unavailable",
        );
        if (head.delivery_mode === "prompt") {
          const updated = await this.queue.recordUnavailablePrompt(
            cwd,
            sessionId,
            head,
            code,
            this.shutdown.signal,
          );
          if (updated?.status === "indeterminate") {
            this.failures.delete(key);
            this.kick(cwd, sessionId);
            return "indeterminate";
          }
        }
        if (
          head.delivery_mode !== "prompt" &&
          (code === "not_found" || code === "session_not_found")
        ) {
          this.failures.delete(key);
          return "unknown_session";
        }
        this.retry(cwd, sessionId, key);
        return "requeued";
      }
      if (state.is_streaming || state.is_compacting || (state.pending_message_count ?? 0) > 0) {
        this.kick(cwd, sessionId);
        return "busy";
      }

      const claimed = await this.queue.claimNext(cwd, sessionId, this.shutdown.signal);
      if (!claimed) {
        this.kick(cwd, sessionId);
        return "busy";
      }
      if (this.stopped) return "paused";
      active.entryId = claimed.id;
      const outcome = await this.queue.withLease(
        cwd,
        sessionId,
        claimed,
        () => this.dispatch(cwd, sessionId, claimed),
        () =>
          this.log(
            {
              sessionId,
              entryId: claimed.id,
              attempt: claimed.attempt,
              code: "lease_renewal_failed",
            },
            "Queue lease renewal failed",
          ),
        this.shutdown.signal,
      );
      if (outcome === null) {
        this.kick(cwd, sessionId);
        return "busy";
      }
      if (outcome === "requeued") {
        this.retry(cwd, sessionId, key);
      } else {
        this.failures.delete(key);
        this.kick(cwd, sessionId);
      }
      return outcome;
    } finally {
      this.ticking.delete(key);
      if (this.wakeups.delete(key)) {
        clearTimeout(this.timers.get(key)?.handle);
        this.timers.delete(key);
        this.kick(cwd, sessionId, { immediate: true });
      }
    }
  }

  private async reconcileQueue(
    cwd: string,
    sessionId: string,
    key: string,
    entries: QueuedMessage[],
    active: { entryId?: string },
  ) {
    const entriesToCheck = entries.filter(
      (entry) =>
        entry.status === "indeterminate" && !entry.dismissed_at && entry.delivery_mode !== "prompt",
    );
    if (!entriesToCheck.length) {
      this.reconciliation.delete(key);
      return;
    }
    if ((await this.sessions.hasLiveSession?.(sessionId, cwd)) === false) return;
    const attempts =
      this.reconciliation.get(key) ?? new Map<string, { count: number; next: number }>();
    const remainingIds = new Set(entriesToCheck.map((entry) => entry.id));
    for (const id of attempts.keys()) if (!remainingIds.has(id)) attempts.delete(id);
    const candidates = entriesToCheck.filter((entry) => attempts.get(entry.id)?.next !== Infinity);
    if (!this.reconciliation.has(key) && this.reconciliation.size >= 256) {
      const oldest = this.reconciliation.keys().next().value;
      if (oldest !== undefined) this.reconciliation.delete(oldest);
    }
    this.reconciliation.set(key, attempts);
    const now = Date.now();
    let entry: QueuedMessage | undefined;
    for (const item of candidates) {
      const attempt = attempts.get(item.id);
      if ((attempt?.next ?? 0) > now) continue;
      if (!entry || (attempt?.count ?? 0) < (attempts.get(entry.id)?.count ?? 0)) entry = item;
    }
    if (entry && this.reconciling < MAX_RECONCILE_IN_FLIGHT) {
      active.entryId = entry.id;
      this.reconciling++;
      try {
        const receipt = await this.reconcileSteer(cwd, sessionId, entry);
        const count = (attempts.get(entry.id)?.count ?? 0) + 1;
        const delay = RECONCILE_DELAY[count - 1];
        attempts.set(entry.id, {
          count,
          next: delay === undefined ? Infinity : Date.now() + delay,
        });
        if (receipt && !("conflict" in receipt) && receipt.status === "accepted" && !this.stopped) {
          await this.queue.confirmDelivery(cwd, sessionId, entry, { signal: this.shutdown.signal });
          attempts.set(entry.id, { count, next: Infinity });
        }
      } finally {
        this.reconciling--;
      }
    }
    const next = candidates.reduce(
      (earliest, item) => Math.min(earliest, attempts.get(item.id)?.next ?? 0),
      Infinity,
    );
    if (Number.isFinite(next))
      this.kick(cwd, sessionId, { delay: Math.max(500, next - Date.now()) });
  }

  private async reconcileSteer(cwd: string, sessionId: string, entry: QueuedMessage) {
    const deliveryId = entry.delivery_id ?? entry.id;
    const receipt = await this.steers.lookup(cwd, sessionId, deliveryId, entry.text);
    if (!receipt || "conflict" in receipt) return receipt;
    if ((await this.sessions.hasLiveSession?.(sessionId, cwd)) === false) return receipt;
    return this.steers.reconcile(
      cwd,
      sessionId,
      deliveryId,
      receipt,
      () =>
        this.sessions.command(
          sessionId,
          cwd,
          "delivery_status",
          { mode: "steer", client_message_id: deliveryId, delivery_attempt_id: receipt.attemptId },
          this.shutdown.signal,
        ),
      this.shutdown.signal,
    );
  }

  private async dispatch(
    cwd: string,
    sessionId: string,
    entry: ClaimedMessage,
  ): Promise<DispatchTick> {
    const receipt = await this.reconcileSteer(cwd, sessionId, entry);
    if (this.stopped) return "paused";
    const settle = (outcome: DispatchOutcome) =>
      this.queue.settle(cwd, sessionId, entry.id, entry.claim_id, outcome, this.shutdown.signal);
    if (receipt && "conflict" in receipt) {
      await settle({ status: "failed", error_code: "client_message_id_conflict" });
      return "failed";
    }
    if (receipt?.status === "pending") {
      await settle({ status: "queued", keepDeliveryMode: true });
      return "requeued";
    }
    if (receipt?.status === "indeterminate") {
      await settle({ status: "indeterminate", error_code: receipt.error_code ?? "indeterminate" });
      return "indeterminate";
    }
    if (receipt?.status === "accepted") {
      await settle({ status: "dispatched" });
      return "dispatched";
    }
    if (
      !(await this.queue.beginPrompt(cwd, sessionId, entry, this.shutdown.signal)) ||
      this.stopped
    )
      return "paused";
    const previouslyUnconfirmed = entry.delivery_mode === "prompt";
    const preserveUncertainty = async (code: string): Promise<DispatchTick> => {
      await settle({
        status: previouslyUnconfirmed ? "indeterminate" : "queued",
        error_code: code,
        keepDeliveryMode: true,
      });
      return previouslyUnconfirmed ? "indeterminate" : "requeued";
    };
    let result: { success: boolean; code?: string; data?: unknown };
    try {
      // Retry with the same logical ID so the Worker can recognize its prior delivery.
      result = await this.sessions.command(
        sessionId,
        cwd,
        "prompt",
        {
          message: entry.text,
          client_message_id: entry.delivery_id ?? entry.id,
        },
        this.shutdown.signal,
      );
    } catch {
      this.log(
        { sessionId, entryId: entry.id, attempt: entry.attempt, code: "dispatch_threw" },
        "Queue delivery will be retried",
      );
      if (this.stopped) return "paused";
      return preserveUncertainty("dispatch_threw");
    }
    if (this.stopped) return "paused";
    if (result.success) {
      const data = result.data as { durableMessageId?: string } | undefined;
      const deliveredId = data?.durableMessageId;
      await settle({
        status: "dispatched",
        ...(deliveredId ? { delivered_message_id: deliveredId } : {}),
      });
      return "dispatched";
    }
    const code =
      typeof result.code === "string" && result.code ? result.code : "runtime_command_failed";
    this.log(
      { sessionId, entryId: entry.id, attempt: entry.attempt, code },
      "Queue delivery failed",
    );
    if (isPromptDeliveryIndeterminate(code)) return preserveUncertainty(code);
    if (RETRYABLE.has(code)) {
      const updated = await settle({
        status: previouslyUnconfirmed ? "retry_unconfirmed_prompt" : "queued",
        error_code: code,
      });
      return updated?.status === "indeterminate" ? "indeterminate" : "requeued";
    }
    if (previouslyUnconfirmed && code !== "client_message_id_conflict")
      return preserveUncertainty(code);
    await settle({ status: "failed", error_code: code });
    return "failed";
  }
}
