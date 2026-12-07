import { randomUUID } from "node:crypto";
import { parseStreamCursor, streamGap, type SseEventRecord } from "../event-store.js";
import type { TurnArtifactRecord } from "../../../storage/sqlite/event-journal-command.js";
import type { EventStore, ConversationEventHubOptions, HubLogger } from "./types.js";
import { streamKey, versionedPayload, chunkTextPayload, matchesWorkspace } from "./records.js";
import { ConversationStreams } from "./streams.js";
import { ConversationProjection } from "./projection.js";
import { ConversationDelivery } from "./delivery.js";

/** Serialize durable appends before live delivery and own stream failure epochs. */
export class ConversationPublication {
  private readonly publishing = new Map<string, Promise<void>>();
  constructor(
    private readonly eventStore: EventStore,
    private readonly options: ConversationEventHubOptions,
    private readonly streams: ConversationStreams,
    private readonly projection: ConversationProjection,
    private readonly delivery: ConversationDelivery,
    private readonly log: HubLogger,
  ) {}

  pending(cwd?: string): Promise<void>[] {
    return [...this.publishing]
      .filter(([key]) => matchesWorkspace(key, cwd))
      .map(([, promise]) => promise);
  }

  supportsAtomicArtifacts(): boolean {
    return this.eventStore.publishRecord !== undefined;
  }

  async latestCursor(cwd: string, sessionId: string): Promise<string | null> {
    if (this.eventStore.latestCursor) return this.eventStore.latestCursor(cwd, sessionId);
    const records = await this.eventStore.readAfter(cwd, sessionId);
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const id = records[index]?.id;
      if (id) return id;
    }
    return null;
  }

  publish(
    cwd: string,
    sessionId: string,
    payload: Record<string, unknown>,
    guard?: AbortSignal,
    turn?: TurnArtifactRecord,
  ): Promise<void> {
    if (guard && !(guard instanceof AbortSignal))
      return Promise.reject(new TypeError("Conditional event publication requires an AbortSignal"));
    const key = streamKey(cwd, sessionId);
    const previous = this.publishing.get(key) ?? Promise.resolve();
    const operation = async () => {
      await previous.catch(() => undefined);
      for (const chunk of chunkTextPayload(payload)) {
        if (!(await this.publishOne(cwd, sessionId, key, chunk, guard, turn))) return;
        if (guard?.aborted) return;
      }
    };
    const requested = this.eventStore.serialize
      ? this.eventStore.serialize(cwd, sessionId, turn ? { payload, turn } : payload, operation)
      : operation();
    const next = requested.catch((error: unknown) => {
      const identity = this.streams.get(cwd, sessionId);
      identity.tainted = true;
      this.log(
        "warn",
        `Conversation event persistence failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      const canPublish = () => !guard?.aborted;
      if (canPublish()) {
        const gap = streamGap(sessionId, "epoch_changed", {});
        this.delivery.deliver(key, { type: "stream.gap" }, gap, canPublish);
      }
      if (turn) throw error;
    });
    const drain = Promise.allSettled([previous, next]).then(() => undefined);
    this.publishing.set(key, drain);
    void drain.then(() => {
      if (this.publishing.get(key) === drain) this.publishing.delete(key);
    });
    return next;
  }

  private async publishOne(
    cwd: string,
    sessionId: string,
    key: string,
    payload: Record<string, unknown>,
    guard?: AbortSignal,
    turn?: TurnArtifactRecord,
  ): Promise<boolean> {
    const canPublish = () => !guard?.aborted;
    if (!canPublish()) return false;
    const identity = this.streams.get(cwd, sessionId);
    if (identity.tainted) {
      identity.epoch = this.options.createStreamEpoch?.() || randomUUID();
      identity.nextSequence = 0;
      identity.tainted = false;
      this.projection.rotateEpoch(key, identity.epoch);
      this.log(
        "warn",
        `Rotated conversation stream epoch after persistence failure for ${sessionId}`,
      );
    }
    const sequence = identity.nextSequence + 1;
    const eventPayload = versionedPayload(cwd, sessionId, payload, sequence, identity.epoch);
    const draft: SseEventRecord = {
      event: String(payload.type ?? "runtime.event"),
      id: `${identity.epoch}:${sequence}`,
      data: JSON.stringify(eventPayload),
      created_at: new Date().toISOString(),
    };
    let record = draft;
    if (this.eventStore.publishRecord) {
      const result = await this.eventStore.publishRecord(
        cwd,
        sessionId,
        identity.epoch,
        draft,
        guard,
        turn,
      );
      if (result.outcome === "cancelled" && !guard)
        throw new Error("Conversation stream epoch changed before commit");
      if (result.outcome !== "committed") return false;
      record = result.event;
    } else {
      if (guard) {
        if (!this.eventStore.appendConditional)
          throw new Error("Event store does not support conditional publication");
        if (!(await this.eventStore.appendConditional(cwd, sessionId, draft, guard))) return false;
      } else await this.eventStore.append(cwd, sessionId, draft);
    }
    identity.nextSequence = parseStreamCursor(record.id)?.sequence ?? sequence;
    return canPublish() && this.delivery.deliver(key, payload, record, canPublish);
  }
}
