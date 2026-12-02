import { MAX_EVENT_FILE_BYTES, MAX_EVENT_RECORD_BYTES, replayLimitGap } from "../event-store.js";
import type { SseEventRecord } from "../event-store.js";
import type { Subscriber, EventStore, SubscribeOptions, SubscriberAbandonReason } from "./types.js";
import { MAX_SUBSCRIBER_REPLAY_PENDING } from "./limits.js";
import { streamKey, recordKey, recordPayload } from "./records.js";

const MAX_REPLAY_BACKLOG_BYTES = 6 * 1024 * 1024;
const MAX_GLOBAL_REPLAY_BACKLOG_BYTES = 64 * 1024 * 1024;
let globalReplayBacklogBytes = 0;
// Reserve two bounded sources per read, including one concurrent append before compaction.
const REPLAY_SOURCE_BYTES = MAX_EVENT_FILE_BYTES + MAX_EVENT_RECORD_BYTES + 4096;
const MAX_ACTIVE_REPLAYS = 2;
let activeReplays = 0;

export class ConversationDelivery {
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly pendingInteractions = new Map<string, SseEventRecord[]>();
  constructor(private readonly eventStore: EventStore) {}
  pendingInteraction(
    cwd: string,
    sessionId: string,
    requestId: string,
  ): Record<string, unknown> | undefined {
    return (
      this.pendingInteractions
        .get(streamKey(cwd, sessionId))
        ?.map(recordPayload)
        .find(
          (payload) => payload?.type === "interaction.requested" && payload.requestId === requestId,
        ) ?? undefined
    );
  }
  hasSubscribers(cwd: string, sessionId: string): boolean {
    return (this.subscribers.get(streamKey(cwd, sessionId))?.size ?? 0) > 0;
  }
  resolvePendingInteraction(cwd: string, sessionId: string, requestId: string): void {
    this.resolveInteraction(streamKey(cwd, sessionId), requestId);
  }
  private resolveInteraction(key: string, requestId: string): void {
    if (!requestId) return;
    const pending = this.pendingInteractions.get(key);
    if (!pending) return;

    const request = pending
      .map((record) => recordPayload(record))
      .find(
        (payload) => payload?.type === "interaction.requested" && payload.requestId === requestId,
      );
    const toolCallId =
      request?.questionnaire === true && typeof request.toolCallId === "string"
        ? request.toolCallId
        : null;
    const remaining = pending.filter((record) => {
      const payload = recordPayload(record);
      if (!payload) return true;
      if (payload.type === "interaction.requested" && payload.requestId === requestId) return false;
      if (
        toolCallId !== null &&
        payload.type === "questionnaire.asked" &&
        payload.toolCallId === toolCallId
      )
        return false;
      return true;
    });
    if (remaining.length > 0) this.pendingInteractions.set(key, remaining);
    else this.pendingInteractions.delete(key);
  }
  async subscribe(
    cwd: string,
    sessionId: string,
    lastEventId: string | undefined,
    deliver: (record: SseEventRecord) => unknown,
    replay = true,
    options: SubscribeOptions = {},
  ): Promise<() => void> {
    const key = streamKey(cwd, sessionId);
    const set = this.subscribers.get(key) ?? new Set<Subscriber>();
    let subscriber: Subscriber;
    let cancelReplay: (() => void) | undefined;
    const unsubscribe = () => {
      if (subscriber.cancelled) return;
      subscriber.cancelled = true;
      globalReplayBacklogBytes -= subscriber.pendingBytes;
      subscriber.pendingBytes = 0;
      subscriber.pending.length = 0;
      subscriber.delivered.clear();
      options.signal?.removeEventListener("abort", unsubscribe);
      set.delete(subscriber);
      if (set.size === 0) this.subscribers.delete(key);
      cancelReplay?.();
      cancelReplay = undefined;
    };
    const abandon = (reason: SubscriberAbandonReason) => {
      if (subscriber.cancelled) return;
      unsubscribe();
      try {
        options.onAbandon?.(reason);
      } catch {
        // A transport cleanup callback must not interrupt event publication.
      }
    };
    subscriber = {
      ready: false,
      pending: [],
      pendingBytes: 0,
      delivered: new Set(),
      cancelled: false,
      deliver,
      abandon,
    };
    set.add(subscriber);
    this.subscribers.set(key, set);
    if (options.signal?.aborted) {
      unsubscribe();
      return unsubscribe;
    }
    options.signal?.addEventListener("abort", unsubscribe, { once: true });
    const send = (record: SseEventRecord): boolean => {
      if (subscriber.cancelled) return false;
      const identity = recordKey(record);
      if (subscriber.delivered.has(identity)) return true;
      subscriber.delivered.add(identity);
      if (deliver(record) === false) {
        abandon("delivery_failed");
        return false;
      }
      return true;
    };
    let releaseReplay: (() => void) | undefined;
    try {
      let records: SseEventRecord[] | undefined = [];
      if (replay && activeReplays >= MAX_ACTIVE_REPLAYS) {
        records = [replayLimitGap(sessionId, lastEventId)];
      } else if (replay) {
        activeReplays++;
        let reading = true;
        let finished = false;
        releaseReplay = () => {
          if (finished || reading) return;
          finished = true;
          activeReplays--;
        };
        const read = Promise.resolve()
          .then(() => this.eventStore.readAfter(cwd, sessionId, lastEventId, REPLAY_SOURCE_BYTES))
          .finally(() => {
            reading = false;
            if (subscriber.cancelled) releaseReplay?.();
          });
        const cancelled = new Promise<undefined>((resolve) => {
          cancelReplay = () => resolve(undefined);
        });
        if (subscriber.cancelled) cancelReplay?.();
        records = await Promise.race([read, cancelled]);
        cancelReplay = undefined;
      }
      if (!records || subscriber.cancelled) return unsubscribe;
      let replayBytes = 0;
      for (const record of records) {
        await options.beforeReplayRecord?.();
        if (!send(record)) return unsubscribe;
        replayBytes += Buffer.byteLength(record.data);
        if (replayBytes >= 64 * 1024) {
          // Replay is synchronous delivery into a bounded transport. Give socket
          // consumers a chance to drain between batches without letting live
          // events overtake history (subscriber.ready remains false).
          await new Promise<void>((resolve) => setImmediate(resolve));
          replayBytes = 0;
        }
      }
      records = undefined;
      releaseReplay?.();
      // A page refresh has no in-memory SSE cursor. Re-deliver interactions that
      // are still waiting for a browser response so the UI can reconstruct the
      // prompt without replaying the whole durable conversation.
      const pendingInteraction = this.pendingInteractions.get(key);
      if (pendingInteraction) {
        for (const record of pendingInteraction) {
          await options.beforeReplayRecord?.();
          if (!send(record)) return unsubscribe;
        }
      }
      for (const record of subscriber.pending) {
        await options.beforeReplayRecord?.();
        if (!send(record)) return unsubscribe;
      }
      subscriber.ready = true;
      globalReplayBacklogBytes -= subscriber.pendingBytes;
      subscriber.pendingBytes = 0;
      subscriber.pending.length = 0;
      subscriber.delivered.clear();
      return unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    } finally {
      releaseReplay?.();
    }
  }
  deliver(
    key: string,
    payload: Record<string, unknown>,
    record: SseEventRecord,
    canPublish: () => boolean,
  ): boolean {
    const type = String(payload.type ?? "");
    if (type === "questionnaire.asked" || type === "interaction.requested") {
      const pending = this.pendingInteractions.get(key) ?? [];
      // Parallel tool calls can each wait for browser input. Keep every
      // unresolved request so a fresh browser attachment restores the queue.
      const remaining = pending.filter((candidate) => {
        const previous = recordPayload(candidate);
        if (previous?.type !== type) return true;
        return type === "questionnaire.asked"
          ? previous.toolCallId !== payload.toolCallId
          : previous.requestId !== payload.requestId;
      });
      this.pendingInteractions.set(key, [...remaining, record]);
    } else if (type === "interaction.resolved") {
      this.resolveInteraction(key, String(payload.requestId ?? ""));
    } else if (type === "questionnaire.finished") {
      const remaining = (this.pendingInteractions.get(key) ?? []).filter((candidate) => {
        const previous = recordPayload(candidate);
        return previous?.toolCallId !== payload.toolCallId;
      });
      if (remaining.length) this.pendingInteractions.set(key, remaining);
      else this.pendingInteractions.delete(key);
    } else if (type === "operation.settled") {
      this.pendingInteractions.delete(key);
    }
    for (const subscriber of this.subscribers.get(key) ?? []) {
      if (!canPublish()) return false;
      if (subscriber.cancelled) continue;
      if (subscriber.ready) {
        if (!canPublish()) return false;
        if (subscriber.deliver(record) === false) {
          subscriber.abandon("delivery_failed");
        }
      } else {
        const bytes = Buffer.byteLength(record.data) + 128;
        if (
          subscriber.pending.length >= MAX_SUBSCRIBER_REPLAY_PENDING ||
          subscriber.pendingBytes + bytes > MAX_REPLAY_BACKLOG_BYTES ||
          globalReplayBacklogBytes + bytes > MAX_GLOBAL_REPLAY_BACKLOG_BYTES
        ) {
          subscriber.abandon("replay_backlog_overflow");
        } else {
          subscriber.pending.push(record);
          subscriber.pendingBytes += bytes;
          globalReplayBacklogBytes += bytes;
        }
      }
    }
    return true;
  }
}
