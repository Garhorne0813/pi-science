import type { QueuedMessage, ToolPresentation } from "@pi-science/contracts";

/** Queue and steer wire types come straight from the shared contract so the
 *  server and the composer cannot drift apart. */
export type { QueuedMessage, QueuedMessageStatus, SessionQueue, SteerDeliveryStatus } from "@pi-science/contracts";

/** A dispatch answers with the settled entry and the delivery outcome. An
 *  indeterminate receipt means the steer may have landed but is unconfirmed. */
export interface QueueDispatchReceipt {
  entry: QueuedMessage;
  status: "accepted" | "indeterminate";
  error_code?: string;
}

/** Wire types shared by the REST calls, the SSE transport and the runtime store. */
export interface PiScienceEvent {
  type: string;
  sessionId?: string;
  [key: string]: unknown;
}

export interface SessionInfo {
  id: string;
  cwd: string;
  name?: string;
  created_at?: string;
  updated_at?: string;
  project_id?: string | null;
}

export interface SessionListPage {
  sessions: SessionInfo[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface AvailableModel {
  id: string;
  provider: string;
  model: string;
  label: string;
  custom?: boolean;
  reasoning?: boolean;
  thinking_levels?: string[];
  context_window?: number | null;
  capability_source?: string;
  max_output_tokens?: number | null;
  input_formats?: string[];
  vision?: boolean;
  tools?: boolean;
}

export interface HistoryMessage {
  id: string;
  role: string;
  client_message_id?: string;
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: string;
  /** Tool-specific metadata persisted by the agent runtime (toolResult details). */
  details?: unknown;
  presentation?: ToolPresentation;
  presentationRole?: "intermediate" | "final";
  turnStatus?: "completed" | "declined" | "aborted" | "failed";
  turnStartedAt?: string;
  turnEndedAt?: string;
  turnId?: string;
  runId?: string;
  itemId?: string;
  parentItemId?: string;
  revision?: number;
  sequence?: number;
  classificationSource?: "explicit" | "legacy_inferred" | "unknown";
}

export type PromptDeliveryState = "pending" | "accepted" | "persisted" | "rejected" | "indeterminate";

export interface PromptRequestStatus {
  status: PromptDeliveryState;
  client_message_id: string;
  durable_message_id?: string;
  error_code?: string;
  dismissed_at?: string;
}

export interface SessionMessagePage {
  messages: HistoryMessage[];
  next_cursor: string | null;
  has_more: boolean;
  snapshot_version: string;
}

export interface SessionUserMessageIndexEntry {
  id: string;
  text: string;
  timestamp?: string | null;
  before: string;
}

export interface SessionUserMessageIndex {
  messages: SessionUserMessageIndexEntry[];
  snapshot_version: string;
}

export interface TurnArtifactItem {
  path: string;
  kind: string;
  mime: string;
  size: number;
  artifactId?: string;
  version?: number;
  revision?: number;
  sha256?: string;
  state?: "declared" | "writing" | "published" | "failed";
  activityId?: string;
  executionId?: string;
  environmentRevision?: string;
  provenanceRef?: string;
}

export interface TurnArtifactTurn {
  turn_id: string;
  session_id: string;
  assistant_message_id: string | null;
  /** 1-based turn ordinal (operation.started count); null for records persisted
   *  before this field existed. Used to anchor the strip to the n-th agent
   *  block on history restore when no assistant message id is available. */
  turn_ordinal: number | null;
  ended_at: string;
  artifacts: TurnArtifactItem[];
}

export interface SessionState {
  id: string;
  cwd: string;
  is_streaming: boolean;
  is_compacting: boolean;
  pending_message_count: number;
  mcp_diagnostics?: string[];
  model?: string;
  thinking?: string;
  context_tokens?: number | null;
  context_window?: number | null;
  context_percent?: number | null;
  compaction_enabled?: boolean;
  compaction_threshold_percent?: number | null;
}

/** Whole-session cumulative stats served by `/api/sessions/:id/stats` and
 *  pushed through `session.stats` SSE events. Mirrors the contracts DTO. */
export interface SessionStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost?: number;
  llmMs?: number;
  toolMs?: number;
  ttftMs?: number;
  ttftSteps?: number;
  decodeMs?: number;
}

export interface InteractionResponse {
  alwaysAllow?: boolean;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}
