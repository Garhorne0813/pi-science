/** PiScienceClient — HTTP+SSE client for the pi-science backend.
 *  Replaces open-science's OpenCodeClient.
 *
 *  The implementation lives in this folder: REST calls (rest.ts), the SSE
 *  transport (sse-transport.ts), the session-name registry (session-names.ts)
 *  and the message cache (message-cache.ts). This module composes them into
 *  the client class and re-exports the public surface unchanged. */

import { clearCachedMessages, readCachedMessages } from "./message-cache";
import * as rest from "./rest";
import { clearAiTitle, clearAiTitleAttempted, clearSessionName } from "./session-names";
import { SseTransport, type TransportReason } from "./sse-transport";
import type { HistoryMessage, InteractionResponse, PiScienceEvent, PromptRequestStatus, QueuedMessage, QueueDispatchReceipt, SessionInfo, SessionListPage, SessionMessagePage, SessionQueue, SessionState, SessionStats, SessionUserMessageIndex, SteerDeliveryStatus, TurnArtifactTurn } from "./types";

export type { TransportReason } from "./sse-transport";

export type {
  AvailableModel,
  HistoryMessage,
  InteractionResponse,
  PiScienceEvent,
  QueuedMessage,
  SessionInfo,
  SessionListPage,
  SessionMessagePage,
  PromptRequestStatus,
  SessionQueue,
  SessionState,
  SessionStats,
  SessionUserMessageIndex,
  SteerDeliveryStatus,
  TurnArtifactTurn,
} from "./types";
export { clampThinkingLevel, conversationModelOptions } from "./models";
export { aiTitleAttemptedAt, cacheSessionName, clearAiTitle, clearAiTitleAttempted, clearSessionName, deriveSessionName, getSessionName, hasAiTitle, markAiTitle, markAiTitleAttempted, moveSessionName, normalizeSessionTitle, noteManualTitleWrite, SESSION_TITLE_MAX_LENGTH, setSessionName, titleWriteEpoch } from "./session-names";
export { clearCachedMessages } from "./message-cache";

// ── Client ──

export class PiScienceClient {
  private baseUrl: string;
  private transport: SseTransport;

  constructor(baseUrl = "") {
    this.baseUrl = baseUrl;  // Empty = use relative URLs (goes through Vite proxy in dev)
    this.transport = new SseTransport(baseUrl);
  }

  get isConnected(): boolean {
    return this.transport.isConnected;
  }

  get connectedSessionId(): string | null {
    return this.transport.connectedSessionId;
  }

  isConnectedTo(sessionId: string, cwd?: string): boolean {
    return this.transport.isConnectedTo(sessionId, cwd);
  }

  isOpenTo(sessionId: string, cwd?: string): boolean {
    return this.transport.isOpenTo(sessionId, cwd);
  }

  // ── REST ──

  async createSession(cwd: string, options: rest.CreateSessionOptions = {}): Promise<{ id: string; cwd?: string; project_id?: string }> {
    return rest.createSession(this.baseUrl, cwd, options);
  }

  async listSessions(cwd: string): Promise<SessionInfo[]> {
    return rest.listSessions(this.baseUrl, cwd);
  }

  async listSessionsPage(cwd: string, options: { cursor?: string | null; limit?: number } = {}): Promise<SessionListPage> {
    return rest.listSessionsPage(this.baseUrl, cwd, options);
  }

  async getMessages(sessionId: string, cwd?: string): Promise<HistoryMessage[]> {
    return rest.getMessages(this.baseUrl, sessionId, cwd);
  }

  /** Gap recovery may resume only from a cursor whose event was accepted by
   * the reducer. The server's newest durable cursor may be newer than the REST
   * snapshot and would allow a snapshot→cursor TOCTOU window to skip an event. */
  async getConversationResumeCursor(sessionId: string, cwd: string): Promise<string | null> {
    return this.transport.getRecoveryResumeCursor(cwd, sessionId);
  }

  async getMessagesPage(
    sessionId: string,
    cwd?: string,
    options: { before?: string | null; limit?: number } = {},
  ): Promise<SessionMessagePage> {
    return rest.getMessagesPage(this.baseUrl, sessionId, cwd, options);
  }

  async getUserMessageIndex(sessionId: string, cwd?: string): Promise<SessionUserMessageIndex> {
    return rest.getUserMessageIndex(this.baseUrl, sessionId, cwd);
  }

  async getTurnArtifacts(sessionId: string, cwd?: string): Promise<{ turns: TurnArtifactTurn[] }> {
    return rest.getTurnArtifacts(this.baseUrl, sessionId, cwd);
  }

  /** Return the most recently cached message snapshot for a session, or null.
   *  Used to render the conversation instantly on switch before the network
   *  response arrives. */
  getCachedMessages(sessionId: string, cwd?: string): HistoryMessage[] | null {
    if (!cwd) return null;
    return readCachedMessages(cwd, sessionId);
  }

  async resumeSession(sessionId: string, cwd: string): Promise<void> {
    return rest.resumeSession(this.baseUrl, sessionId, cwd);
  }

  async getSessionState(sessionId: string, cwd: string): Promise<SessionState> {
    return rest.getSessionState(this.baseUrl, sessionId, cwd);
  }

  async getSessionStats(sessionId: string, cwd: string): Promise<SessionStats> {
    return rest.getSessionStats(this.baseUrl, sessionId, cwd);
  }

  async forkSession(sessionId: string, cwd: string, entryId?: string): Promise<{ id: string }> {
    return rest.forkSession(this.baseUrl, sessionId, cwd, entryId);
  }

  async sendPrompt(sessionId: string, message: string, clientMessageId: string, cwd?: string): Promise<PromptRequestStatus> {
    return rest.sendPrompt(this.baseUrl, sessionId, message, clientMessageId, cwd);
  }

  async getPromptRequestStatus(sessionId: string, clientMessageId: string, cwd?: string): Promise<PromptRequestStatus> {
    return rest.getPromptRequestStatus(this.baseUrl, sessionId, clientMessageId, cwd);
  }

  async dismissPromptRequest(sessionId: string, clientMessageId: string, cwd?: string): Promise<PromptRequestStatus> {
    return rest.getPromptRequestStatus(this.baseUrl, sessionId, clientMessageId, cwd, true);
  }

  async sendSteer(sessionId: string, message: string, clientMessageId: string, cwd?: string): Promise<SteerDeliveryStatus> {
    return rest.sendSteer(this.baseUrl, sessionId, message, clientMessageId, cwd);
  }

  async getSteerStatus(sessionId: string, id: string, cwd?: string): Promise<SteerDeliveryStatus> {
    return rest.getSteerStatus(this.baseUrl, sessionId, id, cwd);
  }

  async checkQueueDelivery(sessionId: string, entryId: string, cwd: string): Promise<boolean> {
    return rest.checkQueueDelivery(this.baseUrl, sessionId, entryId, cwd);
  }

  async getSessionQueue(sessionId: string, cwd?: string): Promise<SessionQueue> {
    return rest.getSessionQueue(this.baseUrl, sessionId, cwd);
  }

  async enqueueMessage(sessionId: string, message: string, clientMessageId: string, cwd?: string): Promise<QueuedMessage> {
    return rest.enqueueSessionMessage(this.baseUrl, sessionId, message, clientMessageId, cwd);
  }

  async editQueuedMessage(sessionId: string, entryId: string, message: string, cwd?: string): Promise<QueuedMessage> {
    return rest.editQueuedMessage(this.baseUrl, sessionId, entryId, message, cwd);
  }

  async cancelQueuedMessage(sessionId: string, entryId: string, cwd?: string): Promise<QueuedMessage> {
    return rest.cancelQueuedMessage(this.baseUrl, sessionId, entryId, cwd);
  }

  async dispatchQueuedMessage(sessionId: string, entryId: string, cwd?: string): Promise<QueueDispatchReceipt> {
    return rest.dispatchQueuedMessage(this.baseUrl, sessionId, entryId, cwd);
  }

  async retryQueuedMessage(sessionId: string, entryId: string, cwd?: string): Promise<QueuedMessage> {
    return rest.retryQueuedMessage(this.baseUrl, sessionId, entryId, cwd);
  }

  async resumeQueue(sessionId: string, cwd?: string): Promise<SessionQueue> {
    return rest.resumeSessionQueue(this.baseUrl, sessionId, cwd);
  }

  async setModel(
    sessionId: string,
    model: string,
    cwd?: string,
    thinking?: string,
  ): Promise<{ id?: string; restarted: boolean; replacedBlank?: boolean; model?: string; thinking?: string }> {
    return rest.setModel(this.baseUrl, sessionId, model, cwd, thinking);
  }

  async abort(sessionId: string, cwd?: string): Promise<void> {
    return rest.abort(this.baseUrl, sessionId, cwd);
  }

  /** Persist a session display title on the server (best-effort; the
   *  localStorage registry remains the immediate/fallback source). */
  async setSessionTitle(sessionId: string, title: string, cwd?: string, mode: rest.SessionTitleWriteMode = "override"): Promise<rest.SessionTitleWrite> {
    return rest.setSessionTitle(this.baseUrl, sessionId, title, cwd, mode);
  }

  async deleteSession(sessionId: string, cwd?: string): Promise<void> {
    await rest.deleteSession(this.baseUrl, sessionId, cwd);
    if (cwd) {
      this.transport.clearCursor(cwd, sessionId);
      clearCachedMessages(cwd, sessionId);
      clearSessionName(cwd, sessionId);
      clearAiTitle(cwd, sessionId);
      clearAiTitleAttempted(cwd, sessionId);
    }
  }

  /** Remove the SSE resume cursor for a session (e.g. after it is replaced or
   *  detected missing) so a later connect() does a full replay rather than
   *  resuming from a cursor that no longer belongs to this session. */
  clearCursor(cwd: string, sessionId: string): void {
    this.transport.clearCursor(cwd, sessionId);
  }

  setResumeCursor(cwd: string, sessionId: string, cursor: string | null): void {
    this.transport.setResumeCursor(cwd, sessionId, cursor);
  }

  async respondToInteraction(
    sessionId: string,
    requestId: string,
    response: InteractionResponse,
    cwd?: string,
  ): Promise<{ persistentGrant?: boolean | null; warning?: string }> {
    return rest.respondToInteraction(this.baseUrl, sessionId, requestId, response, cwd);
  }

  /** Ask the control plane to generate an AI title via an isolated Pi runtime. */
  async generateSessionTitle(sessionId: string, cwd: string, manual: boolean): Promise<rest.TitleGenerationResult> {
    return rest.generateSessionTitle(this.baseUrl, sessionId, cwd, manual);
  }

  /** Request science review; skipped responses include a reason. */
  async requestScienceReview(sessionId: string, cwd: string, trigger: "manual" | "auto" = "manual", turnId?: string): Promise<{ id: string; status: string; reason?: string }> {
    return rest.requestScienceReview(this.baseUrl, sessionId, cwd, trigger, turnId);
  }

  // ── SSE ──

  connect(sessionId: string, cwd?: string, reason?: TransportReason): void {
    this.transport.connect(sessionId, cwd, reason);
  }

  reconnect(sessionId: string, cwd?: string, reason?: TransportReason): void {
    this.transport.reconnect(sessionId, cwd, reason);
  }

  disconnect(): void {
    this.transport.disconnect();
  }

  onEvent(fn: (event: PiScienceEvent) => unknown): () => void {
    return this.transport.onEvent(fn);
  }
}

// ── Singleton ──

let clientInstance: PiScienceClient | null = null;

export function getClient(): PiScienceClient {
  if (!clientInstance) {
    clientInstance = new PiScienceClient();
  }
  return clientInstance;
}

export function createClient(baseUrl: string): PiScienceClient {
  clientInstance = new PiScienceClient(baseUrl);
  return clientInstance;
}
