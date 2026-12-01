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

export interface QueueDispatchSessions {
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
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;
  private readonly shutdown = new AbortController();
  private readonly failures = new Map<string, number>();
  private readonly ticking = new Map<string, { sessionId: string; entryId?: string }>();

  constructor(
    private readonly sessions: QueueDispatchSessions,
    private readonly queue: SessionQueueRepository = new SessionQueueRepository(),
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
    if (this.stopped || this.timers.has(key)) return;
    const timer = setTimeout(
      () => {
        this.timers.delete(key);
        void this.tick(cwd, sessionId).catch((error: unknown) => {
          const code =
            error instanceof SyntaxError
              ? "invalid_queue_state"
              : ((error as NodeJS.ErrnoException)?.code ?? "queue_tick_failed");
          this.log({ sessionId, code }, "Queue dispatch failed");
          if (code !== "ENOSPC" && code !== "invalid_queue_state") this.retry(cwd, sessionId, key);
        });
      },
      options.immediate ? 0 : (options.delay ?? this.intervalMs),
    );
    timer.unref?.();
    this.timers.set(key, timer);
  }

  stop(): void {
    this.stopped = true;
    this.shutdown.abort();
    this.failures.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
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
      const unconfirmed = queue.entries.filter((entry) => entry.status === "indeterminate");
      for (const entry of unconfirmed) {
        if (this.stopped) return "paused";
        active.entryId = entry.id;
        const receipt = await this.reconcileSteer(cwd, sessionId, entry);
        if (receipt && !("conflict" in receipt) && receipt.status === "accepted" && !this.stopped) {
          await this.queue.confirmSteer(cwd, sessionId, entry, this.shutdown.signal);
        }
      }
      if (queue.paused) {
        if (unconfirmed.length) this.kick(cwd, sessionId, { delay: 5_000 });
        return "paused";
      }
      const head = queue.entries.find(
        (entry) => entry.status === "queued" || entry.status === "dispatching",
      );
      if (!head) {
        if (unconfirmed.length) this.kick(cwd, sessionId, { delay: 5_000 });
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
        if (code === "not_found" || code === "session_not_found") {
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
    }
  }

  private async reconcileSteer(cwd: string, sessionId: string, entry: QueuedMessage) {
    const receipt = await this.steers.lookup(cwd, sessionId, entry.id, entry.text);
    if (!receipt || "conflict" in receipt) return receipt;
    return this.steers.reconcile(
      cwd,
      sessionId,
      entry.id,
      receipt,
      () =>
        this.sessions.command(
          sessionId,
          cwd,
          "steer_status",
          { client_message_id: entry.id, delivery_attempt_id: receipt.attemptId },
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
      await settle({ status: "queued" });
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
    let result: { success: boolean; code?: string; data?: unknown };
    try {
      // The entry id doubles as the prompt's client message id, so the existing
      // prompt ledger recognises a retried dispatch instead of sending twice.
      result = await this.sessions.command(
        sessionId,
        cwd,
        "prompt",
        {
          message: entry.text,
          client_message_id: entry.id,
        },
        this.shutdown.signal,
      );
    } catch {
      this.log(
        { sessionId, entryId: entry.id, attempt: entry.attempt, code: "dispatch_threw" },
        "Queue delivery will be retried",
      );
      if (this.stopped) return "paused";
      await settle({
        status: "queued",
        error_code: "dispatch_threw",
      });
      return "requeued";
    }
    if (this.stopped) return "paused";
    if (result.success) {
      // The worker reports the persisted message id as `durableMessageId`;
      // older command results used the snake_case field. Prefer the current
      // name so a dispatched entry links to the message the thread shows.
      const data = result.data as
        | { durableMessageId?: string; durable_message_id?: string }
        | undefined;
      const deliveredId =
        typeof data?.durableMessageId === "string"
          ? data.durableMessageId
          : typeof data?.durable_message_id === "string"
            ? data.durable_message_id
            : undefined;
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
    if (RETRYABLE.has(code) || isPromptDeliveryIndeterminate(code)) {
      await settle({
        status: "queued",
        error_code: code,
      });
      return "requeued";
    }
    await settle({
      status: "failed",
      error_code: code,
    });
    return "failed";
  }
}
