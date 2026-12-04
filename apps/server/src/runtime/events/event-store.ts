import { randomUUID } from "node:crypto";
import { withStateStore } from "../../storage/sqlite/standalone-state.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import type {
  EventPublishResult,
  EventReplay,
  EventRetention,
  JournalEvent,
  TurnArtifactRecord,
} from "../../storage/sqlite/event-journal-command.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";

export type SseEventRecord = JournalEvent;
export type EventPublishGuard = (() => boolean) & { readonly signal?: AbortSignal };

/** Cancellation can race SQLite on a different thread. The signal updates the
 * writer's decision flag synchronously, while the callback guards delivery. */
export function eventPublishGuard(signal: AbortSignal): EventPublishGuard {
  return Object.assign(() => !signal.aborted, { signal });
}

export const MAX_EVENT_FILE_BYTES = 20 * 1024 * 1024;
export const TARGET_EVENT_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_EVENT_RECORDS = 5_000;
export const MAX_EVENT_RECORD_BYTES = 2 * 1024 * 1024;

export function parseSseBlock(block: string): SseEventRecord | null {
  let event: string | null = null;
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "id") id = value;
    else if (field === "data") data.push(value);
  }
  if (!event && !id && data.length === 0) return null;
  return { event, id, data: data.join("\n"), created_at: new Date().toISOString() };
}

export interface ParsedStreamCursor {
  epoch: string;
  sequence: number;
}

/** Parse the opaque epoch and its sequence. Epochs have no ordering. */
export function parseStreamCursor(id: string | null): ParsedStreamCursor | null {
  if (!id) return null;
  const separator = id.lastIndexOf(":");
  if (separator <= 0) return null;
  const value = id.slice(separator + 1);
  if (!/^\d+$/.test(value)) return null;
  const sequence = Number(value);
  if (!Number.isSafeInteger(sequence)) return null;
  return { epoch: id.slice(0, separator), sequence };
}

interface EventStoreOptions {
  maxEventFileBytes?: number;
  targetEventFileBytes?: number;
  maxEventRecords?: number;
  maxEventRecordBytes?: number;
}

export class DurableEventStore {
  private readonly retention: EventRetention;

  constructor(
    options: EventStoreOptions = {},
    private readonly stateStore?: SqliteStateStore,
  ) {
    this.retention = {
      maxBytes: options.maxEventFileBytes ?? MAX_EVENT_FILE_BYTES,
      targetBytes: options.targetEventFileBytes ?? TARGET_EVENT_FILE_BYTES,
      maxRecords: options.maxEventRecords ?? MAX_EVENT_RECORDS,
      maxRecordBytes: options.maxEventRecordBytes ?? MAX_EVENT_RECORD_BYTES,
    };
    for (const limit of Object.values(this.retention)) {
      if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new Error("Invalid event retention limit");
    }
  }

  serialize(
    cwd: string,
    sessionId: string,
    payload: unknown,
    operation: () => Promise<void>,
  ): Promise<void> {
    if (this.stateStore)
      return this.stateStore.serializedBounded(
        `events:${JSON.stringify([workspaceIdentity(cwd), sessionId])}`,
        payload,
        operation,
      );
    return operation();
  }

  async append(cwd: string, sessionId: string, event: SseEventRecord): Promise<void> {
    const result = await this.write(
      cwd,
      sessionId,
      parseStreamCursor(event.id)?.epoch ?? null,
      event,
      false,
    );
    if (result.outcome === "cancelled")
      throw new Error("Event belongs to an inactive stream epoch");
  }

  async appendConditional(
    cwd: string,
    sessionId: string,
    event: SseEventRecord,
    guard: EventPublishGuard,
  ): Promise<boolean> {
    const result = await this.write(
      cwd,
      sessionId,
      parseStreamCursor(event.id)?.epoch ?? null,
      event,
      false,
      guard,
    );
    return result.outcome !== "cancelled";
  }

  publishRecord(
    cwd: string,
    sessionId: string,
    epoch: string,
    event: SseEventRecord,
    guard?: EventPublishGuard,
    turn?: TurnArtifactRecord,
  ): Promise<EventPublishResult> {
    return this.write(cwd, sessionId, epoch, event, true, guard, turn);
  }

  async nextSequence(cwd: string, sessionId: string): Promise<number> {
    return withStateStore(this.stateStore, (store) =>
      store.events(workspaceIdentity(cwd), sessionId, { action: "sequence" }),
    );
  }

  async latestCursor(cwd: string, sessionId: string): Promise<string | null> {
    return withStateStore(this.stateStore, (store) =>
      store.events(workspaceIdentity(cwd), sessionId, { action: "latest" }),
    );
  }

  async readAfter(
    cwd: string,
    sessionId: string,
    cursor?: string | null,
    replayLimit?: number,
  ): Promise<SseEventRecord[]> {
    const replay = await withStateStore(this.stateStore, (store) =>
      store.events<EventReplay>(workspaceIdentity(cwd), sessionId, {
        action: "replay",
        cursor: cursor ?? null,
        limit: replayLimit,
      }),
    );
    if (replay.outcome === "limit") return [replayLimitGap(sessionId, cursor)];
    const requested = parseStreamCursor(cursor ?? null);
    if (cursor && !requested)
      return [streamGap(sessionId, "invalid_cursor", { requestedCursor: cursor })];
    if (replay.outcome !== "ok")
      return [streamGap(sessionId, "cursor_missing", { requestedCursor: cursor ?? undefined })];
    if (!requested) return replay.events;
    let previous = requested;
    for (const record of replay.events) {
      const next = parseStreamCursor(record.id);
      const reason = !next
        ? "invalid_cursor"
        : next.epoch !== previous.epoch
          ? "epoch_changed"
          : next.sequence !== previous.sequence + 1
            ? "sequence_hole"
            : undefined;
      if (reason)
        return [
          streamGap(sessionId, reason, {
            requestedCursor: cursor ?? undefined,
            expectedSeq: previous.sequence + 1,
            observedSeq: next?.sequence,
            observedEpoch: next?.epoch,
          }),
        ];
      previous = next!;
    }
    return replay.events;
  }

  private async write(
    cwd: string,
    sessionId: string,
    epoch: string | null,
    event: SseEventRecord,
    allocate: boolean,
    guard?: EventPublishGuard,
    turn?: TurnArtifactRecord,
  ): Promise<EventPublishResult> {
    const workspace = workspaceIdentity(cwd);
    const publishId = allocate ? randomUUID() : undefined;
    const publish = {
      action: "publish" as const,
      event,
      epoch,
      allocate,
      publishId,
      turn,
      retention: this.retention,
    };
    if (!guard)
      return withStateStore(this.stateStore, (store) =>
        store.events(workspace, sessionId, publish),
      );
    if (!guard() || guard.signal?.aborted) return { outcome: "cancelled" };
    const decision = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const cancel = () => {
      Atomics.compareExchange(decision, 0, 0, 1);
    };
    const signal = guard.signal;
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await withStateStore(this.stateStore, async (store) => {
        // Guard callbacks are checked after the writer reaches this fence.
        // Signal-backed guards also cover cancellation until the commit decision.
        const expectedEpoch = await store.events<string | null>(workspace, sessionId, {
          action: "fence",
        });
        if (!guard() || signal?.aborted) return { outcome: "cancelled" };
        return store.events(workspace, sessionId, {
          ...publish,
          guard: { expectedEpoch, decision },
        });
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
}

export function replayLimitGap(sessionId: string, cursor?: string | null): SseEventRecord {
  return streamGap(sessionId, "replay_limit", { requestedCursor: cursor ?? undefined });
}

export function streamGap(
  sessionId: string,
  reason: "cursor_missing" | "sequence_hole" | "epoch_changed" | "invalid_cursor" | "replay_limit",
  details: {
    requestedCursor?: string;
    expectedSeq?: number;
    observedSeq?: number;
    observedEpoch?: string;
  },
): SseEventRecord {
  return {
    event: "stream.gap",
    id: null,
    data: JSON.stringify({
      type: "stream.gap",
      sessionId,
      reason,
      requestedCursor: details.requestedCursor,
      expectedSeq: details.expectedSeq,
      observedSeq: details.observedSeq,
      observedEpoch: details.observedEpoch,
      message:
        "The requested event cursor cannot be replayed continuously; reload the conversation snapshot before applying new deltas.",
    }),
    created_at: new Date().toISOString(),
  };
}

export const durableEventStore = new DurableEventStore();
