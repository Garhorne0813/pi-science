/** Public state shape of the agent runtime store. */

import type { PiScienceClient, PromptRequestStatus, SessionInfo, SessionStats } from "../client/pi-science-client";
import type { ModelSelection, CreateSessionRequest, QueuedMessage } from "@pi-science/contracts";
import type { TransportStatus } from "./transport-status";
import type { ComposerDraft } from "../conversation/composer-document";
import type { Thread } from "./folding/types";

export interface InteractionPresentation {
  titleKey: string;
  titleParams?: Record<string, string | number>;
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  optionLabelKeys?: Record<string, string>;
}

export interface PendingInteraction {
  requestId: string;
  kind?: "permission" | "question" | "confirmation";
  method: "confirm" | "select" | "input" | "editor";
  title: string;
  message?: string;
  options?: Array<string | { label?: string; value?: string }>;
  placeholder?: string;
  prefill?: string;
  /** True for the Pi-Science structured questionnaire bridge request. */
  questionnaire?: boolean;
  toolCallId?: string;
  operation?: string;
  scope?: string;
  effect?: string;
  /** Locale-neutral keys resolved by the card; legacy strings above are the fallback. */
  presentation?: InteractionPresentation;
  /** Only managed MCP tool approvals may save a project-scoped grant. */
  mcpGrant?: { connectorId: string; toolName: string };
}

export interface QuestionnaireOption {
  label: string;
  description: string;
  preview?: string;
}

export interface QuestionnaireQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionnaireOption[];
}

export interface PendingQuestionnaire {
  toolCallId: string;
  questions: QuestionnaireQuestion[];
}

export function hasPendingInteractionData(
  pendingInteraction: PendingInteraction | null,
  pendingQuestionnaire: PendingQuestionnaire | null,
): boolean {
  return Boolean(pendingInteraction || pendingQuestionnaire);
}

/** A questionnaire is actionable only after its matching UI request arrives. */
export function hasActivePendingInteraction(
  pendingInteraction: PendingInteraction | null,
  pendingQuestionnaire: PendingQuestionnaire | null,
): boolean {
  if (!pendingInteraction) return false;
  if (!pendingInteraction.questionnaire) return true;
  return Boolean(
    pendingQuestionnaire
    && pendingInteraction.toolCallId
    && pendingQuestionnaire.toolCallId === pendingInteraction.toolCallId,
  );
}

/** User-facing availability of the active session. Only a foreground attach,
 *  an intentional detach and an exhausted authoritative recovery may change
 *  it; background stream repair is reported through `transportStatus`. */
export type RuntimeStatus = "connecting" | "ready" | "error" | "offline";

export interface RuntimeState {
  // Connection
  status: RuntimeStatus;
  /** Low-level EventSource lifecycle, including the background repair of a
   *  session the user can keep working in. */
  transportStatus: TransportStatus;
  client: PiScienceClient | null;

  // Session
  sessions: SessionInfo[];
  sessionsCursor: string | null;
  sessionsHasMore: boolean;
  sessionsLoading: boolean;
  /** The current workspace's first session page has loaded successfully. */
  sessionsLoaded: boolean;
  /** First-page failure for the current workspace; null after a successful load. */
  sessionsLoadError: string | null;
  activeSessionId: string | null;
  draftApproval?: { cwd: string; approval: NonNullable<CreateSessionRequest["initialApproval"]> } | null;
  draftModelSelection?: { cwd: string; selection: ModelSelection } | null;
  cwd: string;

  // Thread
  thread: Thread;
  historyCursor: string | null;
  historyHasMore: boolean;
  historyLoading: boolean;
  historySnapshotVersion: string;
  working: boolean;
  promptRequestToDismiss: string | null;
  promptDeliveryNotice: "pending" | "indeterminate" | "storage_unavailable" | null;
  /** Explicit lifecycle for the newest turn. `working=false` alone cannot
   *  distinguish a settled answer from an abort or terminal failure. */
  turnLifecycle: "queued" | "active" | "waiting" | "recovering" | "stopping" | "settled" | "aborted" | "failed";
  model: string | null;
  thinking: string | null;
  mcpDiagnostics: string[];
  contextTokens: number | null;
  contextWindow: number | null;
  contextPercent: number | null;
  compactionEnabled: boolean;
  compactionThresholdPercent: number | null;
  /** Whole-session cumulative stats (turns, tool calls, tokens, timing);
   *  refreshed via `session.stats` SSE events and the stats REST endpoint. */
  sessionStats: SessionStats | null;
  pendingInteraction: PendingInteraction | null;
  /** Requests waiting behind the visible interaction, in arrival order. */
  pendingInteractionQueue: PendingInteraction[];
  pendingQuestionnaire: PendingQuestionnaire | null;
  /** Increments after a turn settles so workspace file views can reload. */
  fileRevision: number;

  /** Follow-up messages for the active session, as the server reports them.
   *  `queueSessionId` keeps a late reply from painting another conversation. */
  queuedMessages: QueuedMessage[];
  queueSessionId: string | null;
  queuePaused: boolean;


  // Draft (unsent message)
  composerDrafts: Record<string, ComposerDraft>;

  // Actions
  connect: (cwd: string, sessionId?: string) => Promise<void>;
  disconnect: () => void;
  dismissPromptRequest: (clientMessageId: string) => Promise<PromptRequestStatus | null>;
  sendPrompt: (message: string, clientMessageId?: string) => Promise<string | null>;
  /** Deliver extra instructions to the running turn. */
  sendSteer: (message: string, clientMessageId?: string) => Promise<void>;
  /** Stage a message that runs after the current turn ends. */
  enqueueMessage: (message: string, clientMessageId?: string) => Promise<void>;
  loadQueue: () => Promise<void>;
  editQueuedMessage: (entryId: string, text: string) => Promise<void>;
  cancelQueuedMessage: (entryId: string) => Promise<void>;
  resumeQueue: () => Promise<void>;
  dispatchQueuedMessage: (entryId: string) => Promise<"accepted" | "indeterminate">;
  retryQueuedMessage: (entryId: string) => Promise<void>;
  abort: () => Promise<void>;
  setModel: (model: string, thinking?: string) => Promise<string | null>;
  respondToInteraction: (response: { value?: string; confirmed?: boolean; cancelled?: boolean; alwaysAllow?: boolean }, expectedRequestId?: string) => Promise<void>;
  loadSessions: (cwd?: string) => Promise<SessionInfo[]>;
  loadMoreSessions: () => Promise<number>;
  loadSession: (sessionId: string) => Promise<void>;
  loadOlderMessages: () => Promise<number>;
  forkSession: (sessionId: string) => Promise<string>;
  createNewSession: (options?: { idempotencyKey?: string }) => Promise<string>;
  deleteSession: (sessionId: string) => Promise<void>;
  removeSession: (sessionId: string) => void;
  setDraft: (text: string | ((previous: string) => string), key: string) => void;
  updateComposerDraft: (key: string, update: (draft: ComposerDraft) => ComposerDraft) => void;
}

export interface SessionReplacement {
  cwd: string;
  oldId: string;
  newId: string;
}
