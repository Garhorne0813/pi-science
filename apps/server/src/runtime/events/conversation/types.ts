import type {
  EventPublishResult,
  TurnArtifactRecord,
} from "../../../storage/sqlite/event-journal-command.js";
import type { ProductInput } from "../product-input.js";
import type { EventPublishGuard, SseEventRecord } from "../event-store.js";

export type SubscriberAbandonReason = "delivery_failed" | "replay_backlog_overflow";

export type SubscribeOptions = {
  beforeReplayRecord?: () => Promise<void>;
  signal?: AbortSignal;
  onAbandon?: (reason: SubscriberAbandonReason) => void;
};

export type Subscriber = {
  ready: boolean;
  pending: SseEventRecord[];
  pendingBytes: number;
  delivered: Set<string>;
  cancelled: boolean;
  deliver: (record: SseEventRecord) => unknown;
  abandon: (reason: SubscriberAbandonReason) => void;
};

export type EventStore = {
  append(cwd: string, sessionId: string, event: SseEventRecord): Promise<void>;
  appendConditional?: (
    cwd: string,
    sessionId: string,
    event: SseEventRecord,
    guard: EventPublishGuard,
  ) => Promise<boolean>;
  publishRecord?: (
    cwd: string,
    sessionId: string,
    epoch: string,
    event: SseEventRecord,
    guard?: EventPublishGuard,
    turn?: TurnArtifactRecord,
  ) => Promise<EventPublishResult>;
  serialize?: (
    cwd: string,
    sessionId: string,
    payload: unknown,
    operation: () => Promise<void>,
  ) => Promise<void>;
  latestCursor?: (cwd: string, sessionId: string) => Promise<string | null>;
  readAfter(
    cwd: string,
    sessionId: string,
    lastEventId?: string | null,
    replayLimit?: number,
  ): Promise<SseEventRecord[]>;
  nextSequence?: (cwd: string, sessionId: string) => Promise<number>;
};

export type StreamIdentityState = {
  epoch: string;
  nextSequence: number;
  tainted: boolean;
};

export type ConversationEventHubOptions = {
  createStreamEpoch?: () => string;
};

export type BindingOptions = {
  activeSessionId: () => string | null;
  /** Worker startup cost measured by the runtime client, for the startup log line. */
  startupMs?: number;
  onBusy: (busy: boolean) => void;
  onExit: () => void;
  observe?: (
    event: ProductInput,
    sessionId: string,
    identity: { turnId: string; turnOrdinal: number } | undefined,
  ) => Promise<void> | void;
};

export type TurnState = {
  hadText: boolean;
  hadError: boolean;
  /** A model attempt failed on its own; a retry may still complete the run. */
  sawModelError: boolean;
  lastRuntimeError?: string;
  hadActivity: boolean;
  /** Accumulated assistant content deltas keyed by `${messageKey}:${contentIndex}`.
   *  Text and thinking parts share the map: the content index is unique per part. */
  contentByKey: Map<string, string>;
  revisionByKey: Map<string, number>;
  anonymousSerial: number;
  activeAnonymousKey: string | null;
  turnOrdinal: number;
  turnId: string | null;
  runId: string | null;
  streamEpoch: string;
};

export type StderrChunk = { text: string; at: number; turn: number };

export type PendingText = {
  cwd: string;
  sessionId: string;
  payload: Record<string, unknown>;
  timer: ReturnType<typeof setTimeout>;
};

// Keep the durable event payload bounded, but large answers/logs must remain
// recoverable. The UI owns the 8KB preview; the transport should not silently
// turn a 100KB answer into a clipped message.

export type HubLogger = (level: "info" | "warn" | "error", message: string) => void;
