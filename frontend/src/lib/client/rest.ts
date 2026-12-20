import { clearLocalPromptRequests } from "./prompt-request-cache";
/** REST calls against the pi-science control plane. Each function takes the
 *  client's base URL (empty string = relative URLs through the Vite proxy). */

import { request, responseError, RUNTIME_START_TIMEOUT_MS } from "./http";
import { apiRequest } from "./api";
import { cacheMessages } from "./message-cache";
import type { HistoryMessage, InteractionResponse, PromptRequestStatus, QueuedMessage, QueueDispatchReceipt, SessionInfo, SessionListPage, SessionMessagePage, SessionQueue, SessionState, SessionStats, SessionUserMessageIndex, SteerDeliveryStatus, TurnArtifactTurn } from "./types";
import type { CreateSessionRequest } from "@pi-science/contracts";
import { parseWirePayload } from "./wire-schema";

export interface CreateSessionOptions {
  model?: string;
  thinking?: string;
  initialApproval?: CreateSessionRequest["initialApproval"];
  /** Retry identity: a replayed create with the same key adopts the session the first attempt started. */
  idempotencyKey?: string;
}

export async function createSession(baseUrl: string, cwd: string, options: CreateSessionOptions = {}): Promise<{ id: string; cwd?: string; project_id?: string }> {
  const config = options.model ? { model: options.model, ...(options.thinking ? { thinking: options.thinking } : {}) } : {};
  const res = await request(`${baseUrl}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    timeoutMs: RUNTIME_START_TIMEOUT_MS,
    body: JSON.stringify({
      cwd,
      config,
      ...(options.initialApproval ? { initialApproval: options.initialApproval } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Create session failed: ${res.statusText}`));
  }
  const { createSessionResponseSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data, createSessionResponseSchema, "Create session failed");
}

export async function listSessions(baseUrl: string, cwd: string): Promise<SessionInfo[]> {
  const params = new URLSearchParams({ cwd });
  const res = await request(`${baseUrl}/api/sessions?${params}`);
  const data = await res.json().catch(() => ([]));
  if (!res.ok) throw new Error(responseError(data, `List sessions failed: ${res.statusText}`));
  const { sessionInfoSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data, sessionInfoSchema.array(), "List sessions failed").map((session) => ({
    ...session,
    name: session.name ?? undefined,
    created_at: session.created_at ?? undefined,
    updated_at: session.updated_at ?? undefined,
  }));
}

export async function listSessionsPage(
  baseUrl: string,
  cwd: string,
  options: { cursor?: string | null; limit?: number } = {},
): Promise<SessionListPage> {
  const params = new URLSearchParams({ cwd, limit: String(options.limit ?? 30) });
  if (options.cursor) params.set("cursor", options.cursor);
  const res = await request(`${baseUrl}/api/sessions?${params}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(responseError(data, `List sessions failed: ${res.statusText}`));
  // Accept the pre-pagination shape during rolling upgrades and in older
  // test fixtures; new servers always return the page envelope.
  const normalized = Array.isArray(data)
    ? { sessions: data, next_cursor: null, has_more: false }
    : data;
  const { sessionListPageSchema } = await import("@pi-science/contracts");
  const page = parseWirePayload(normalized, sessionListPageSchema, "List sessions failed");
  return {
    sessions: page.sessions.map((session) => ({
      ...session,
      name: session.name ?? undefined,
      created_at: session.created_at ?? undefined,
      updated_at: session.updated_at ?? undefined,
    })),
    next_cursor: page.next_cursor,
    has_more: page.has_more,
  };
}

export async function getMessagesPage(
  baseUrl: string,
  sessionId: string,
  cwd?: string,
  options: { before?: string | null; limit?: number } = {},
): Promise<SessionMessagePage> {
  const params = new URLSearchParams();
  if (cwd) params.set("cwd", cwd);
  if (options.before) params.set("before", options.before);
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const query = params.toString();
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/messages${query ? `?${query}` : ""}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Load messages failed: ${res.statusText}`));
  }
  const { sessionMessagePageSchema } = await import("@pi-science/contracts");
  const page = parseWirePayload(data, sessionMessagePageSchema, "Load messages failed");
  const messages = page.messages as HistoryMessage[];
  // Persist to the local cache so the next switch to this session can
  // render instantly before the network response arrives.
  if (cwd && !options.before) cacheMessages(cwd, sessionId, messages);
  return { ...page, messages };
}

export async function getMessages(baseUrl: string, sessionId: string, cwd?: string): Promise<HistoryMessage[]> {
  return (await getMessagesPage(baseUrl, sessionId, cwd)).messages;
}

export async function getConversationResumeCursor(baseUrl: string, sessionId: string, cwd: string): Promise<string | null> {
  const params = new URLSearchParams({ cwd });
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/events/cursor?${params}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Load conversation cursor failed: ${res.statusText}`));
  }
  return typeof data.resumeCursor === "string" && data.resumeCursor.length > 0 ? data.resumeCursor : null;
}

export async function getUserMessageIndex(baseUrl: string, sessionId: string, cwd?: string): Promise<SessionUserMessageIndex> {
  const params = new URLSearchParams();
  if (cwd) params.set("cwd", cwd);
  const query = params.toString();
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/messages/index${query ? `?${query}` : ""}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Load message index failed: ${res.statusText}`));
  }
  const { sessionUserMessageIndexSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data, sessionUserMessageIndexSchema, "Load message index failed");
}

export async function getTurnArtifacts(baseUrl: string, sessionId: string, cwd?: string): Promise<{ turns: TurnArtifactTurn[] }> {
  const params = new URLSearchParams();
  if (cwd) params.set("cwd", cwd);
  const query = params.toString();
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/artifacts${query ? `?${query}` : ""}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Load turn artifacts failed: ${res.statusText}`));
  }
  return { turns: Array.isArray(data.turns) ? data.turns : [] };
}

export async function resumeSession(baseUrl: string, sessionId: string, cwd: string): Promise<void> {
  const params = new URLSearchParams({ cwd });
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/resume?${params}`, {
    method: "POST",
    timeoutMs: RUNTIME_START_TIMEOUT_MS,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Resume session failed: ${res.statusText}`));
  }
}

export async function getSessionState(baseUrl: string, sessionId: string, cwd: string): Promise<SessionState> {
  const params = new URLSearchParams({ cwd });
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/state?${params}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Read session state failed: ${res.statusText}`));
  }
  const { sessionStateSchema } = await import("@pi-science/contracts");
  const state = parseWirePayload(data, sessionStateSchema, "Read session state failed");
  return {
    ...state,
    model: state.model ?? undefined,
    thinking: state.thinking ?? undefined,
  };
}

export async function getSessionStats(baseUrl: string, sessionId: string, cwd: string): Promise<SessionStats> {
  const params = new URLSearchParams({ cwd });
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/stats?${params}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Read session stats failed: ${res.statusText}`));
  }
  const { sessionStatsSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.stats, sessionStatsSchema, "Read session stats failed");
}

export async function forkSession(baseUrl: string, sessionId: string, cwd: string, entryId?: string): Promise<{ id: string }> {
  const params = new URLSearchParams({ cwd });
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/fork?${params}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    timeoutMs: RUNTIME_START_TIMEOUT_MS,
    body: JSON.stringify(entryId ? { entry_id: entryId } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Fork session failed: ${res.statusText}`));
  }
  return { id: data.id };
}

const promptDeliveryStates = new Set(["pending", "accepted", "persisted", "rejected", "indeterminate"]);

function parsePromptDelivery(data: unknown, clientMessageId: string): PromptRequestStatus | null {
  if (!data || typeof data !== "object") return null;
  const fields = data as Record<string, unknown>;
  if (typeof fields.status !== "string" || !promptDeliveryStates.has(fields.status)
      || fields.client_message_id !== clientMessageId) return null;
  return {
    status: fields.status as PromptRequestStatus["status"],
    client_message_id: clientMessageId,
    ...(typeof fields.durable_message_id === "string" ? { durable_message_id: fields.durable_message_id } : {}),
    ...(typeof fields.error_code === "string" ? { error_code: fields.error_code } : {}),
    ...(typeof fields.dismissed_at === "string" ? { dismissed_at: fields.dismissed_at } : {}),
  };
}

export async function sendPrompt(baseUrl: string, sessionId: string, message: string, clientMessageId: string, cwd?: string): Promise<PromptRequestStatus> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/prompts${params}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, client_message_id: clientMessageId }),
  });
  const data = await res.json().catch(() => null);
  const delivery = parsePromptDelivery(data, clientMessageId);
  if (!res.ok) {
    throw Object.assign(new Error(responseError(data, `Send prompt failed: ${res.statusText}`)), {
      code: typeof data?.code === "string" ? data.code : undefined,
      status: res.status,
      blockingClientMessageId: typeof data?.blocking_client_message_id === "string" ? data.blocking_client_message_id : undefined,
      deliveryState: delivery?.status,
    });
  }
  if (!delivery || data?.ok === false) {
    throw Object.assign(new Error("Send prompt failed: invalid response payload"), {
      status: res.status,
      deliveryState: "indeterminate" as const,
    });
  }
  return delivery;
}

export async function getPromptRequestStatus(baseUrl: string, sessionId: string, clientMessageId: string, cwd?: string, dismiss = false): Promise<PromptRequestStatus> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/prompt-requests/${clientMessageId}${dismiss ? "/dismiss" : ""}${params}`, dismiss ? { method: "POST" } : undefined);
  const action = dismiss ? "End prompt wait" : "Read prompt status";
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(responseError(data, `${action} failed: ${res.statusText}`)), {
      code: typeof data?.code === "string" ? data.code : undefined,
      status: res.status,
    });
  }
  const delivery = parsePromptDelivery(data, clientMessageId);
  if (!delivery || data?.ok === false) throw new Error(`${action} failed: invalid response payload`);
  return delivery;
}

export async function setModel(
  baseUrl: string,
  sessionId: string,
  model: string,
  cwd?: string,
  thinking?: string,
): Promise<{ id?: string; restarted: boolean; replacedBlank?: boolean; model?: string; thinking?: string }> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/model${params}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, thinking }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Set model failed: ${res.statusText}`));
  }
  return {
    id: data.id,
    restarted: data.restarted === true,
    replacedBlank: data.replaced_blank === true,
    model: data.model,
    thinking: data.thinking,
  };
}

export async function abort(baseUrl: string, sessionId: string, cwd?: string): Promise<void> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/abort${params}`, { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    const error = new Error(responseError(data, `Abort failed: ${res.statusText}`)) as Error & {
      code?: string;
      status?: number;
    };
    error.code = typeof data.code === "string" ? data.code : undefined;
    error.status = res.status;
    throw error;
  }
}

export async function deleteSession(baseUrl: string, sessionId: string, cwd?: string): Promise<void> {
  const params = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}${params}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Delete session failed: ${res.statusText}`));
  }
  clearLocalPromptRequests(cwd, sessionId);
}

/** How a title write treats a title that is already stored. `initialize` is the
 *  client's first name for a session, derived from its first message, and fills
 *  an empty slot only. `override` is the user typing a name and always wins. */
export type SessionTitleWriteMode = "initialize" | "override";

/** The title stored after the write, which is the caller's own unless
 *  `initialize` found the session already named. */
export interface SessionTitleWrite {
  applied: boolean;
  title: string;
}

export async function setSessionTitle(
  baseUrl: string,
  sessionId: string,
  title: string,
  cwd?: string,
  mode: SessionTitleWriteMode = "override",
): Promise<SessionTitleWrite> {
  const params = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/title${params}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title, mode }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Set session title failed: ${res.statusText}`));
  }
  return {
    applied: data.applied !== false,
    title: typeof data.title === "string" && data.title ? data.title : title,
  };
}

export async function respondToInteraction(
  baseUrl: string,
  sessionId: string,
  requestId: string,
  response: InteractionResponse,
  cwd?: string,
): Promise<{ persistentGrant?: boolean | null; warning?: string }> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(
    `${baseUrl}/api/sessions/${sessionId}/interactions/${encodeURIComponent(requestId)}${params}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(response),
      timeoutMs: 15_000,
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(responseError(data, `Interaction response failed: ${res.statusText}`));
  }
  return { persistentGrant: data.persistentGrant, warning: data.warning };
}

/** What the control plane did with a title request. A request the server
 *  cancelled (`superseded` by a newer request, `deleted` with its session) is
 *  not a model failure and must not surface as one. */
export type TitleGenerationResult =
  | { status: "applied"; title: string }
  | { status: "superseded" }
  | { status: "deleted" }
  | { status: "failed" };

/** Ask the control plane to generate an AI title for a session (Pi runtime).
 *  `manual` records who asked: the server only guards a running session for a
 *  user-requested regenerate, because the settled-turn trigger fires while the
 *  live table may still report busy. */
export async function generateSessionTitle(baseUrl: string, sessionId: string, cwd: string, manual: boolean): Promise<TitleGenerationResult> {
  const res = await request(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/title?cwd=${encodeURIComponent(cwd)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ manual }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) return { status: "failed" };
  if (typeof data.title === "string" && data.title) return { status: "applied", title: data.title };
  if (data.deleted === true) return { status: "deleted" };
  if (data.superseded === true) return { status: "superseded" };
  return { status: "failed" };
}

export type ScienceReview = {
  id: string;
  status: string;
  reason?: string;
  executionIds: string[];
  findings: Array<{ id: string; title: string; body: string }>;
};

const scienceReviewRoute = "/api/project-knowledge/science-review";

function scienceReviewParams(cwd: string, sessionId: string, turnId?: string, messageId?: string): Record<string, string> {
  return {
    cwd, session_id: sessionId,
    ...(turnId ? { turn_id: turnId } : {}),
    ...(messageId ? { message_id: messageId } : {}),
  };
}

export function readScienceReview(baseUrl: string, sessionId: string, cwd: string, target: { turnId?: string; messageId?: string }, signal?: AbortSignal) {
  const search = new URLSearchParams(scienceReviewParams(cwd, sessionId, target.turnId, target.messageId));
  return apiRequest<{ review: ScienceReview | null }>(`${baseUrl}${scienceReviewRoute}?${search}`, { signal });
}

/** Request a review and return the current result for that report. */
export function requestScienceReview(baseUrl: string, sessionId: string, cwd: string, trigger: "manual" | "auto", turnId?: string, messageId?: string) {
  return apiRequest<ScienceReview>(`${baseUrl}${scienceReviewRoute}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...scienceReviewParams(cwd, sessionId, turnId, messageId), trigger }),
  });
}

function queueError(
  data: Record<string, unknown>,
  fallback: string,
  statusCode: number,
): Error & { code?: string; status?: number } {
  const error = new Error(responseError(data, fallback)) as Error & {
    code?: string;
    status?: number;
  };
  error.code = typeof data.code === "string" ? data.code : undefined;
  error.status = statusCode;
  return error;
}

export async function sendSteer(
  baseUrl: string,
  sessionId: string,
  message: string,
  clientMessageId: string,
  cwd?: string,
): Promise<SteerDeliveryStatus> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const url = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/steer`;
  const { steerResponseSchema } = await import("@pi-science/contracts");
  const submit = () => request(url + params, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, client_message_id: clientMessageId }),
  }).catch(() => null);
  const response = await submit();
  if (response) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      if (data.status !== "indeterminate" && data.status !== "pending" && (data.status === "rejected" || response.status < 500))
        throw queueError(data, `Steer failed: ${response.statusText}`, response.status);
    } else {
      const receipt = parseWirePayload(data, steerResponseSchema, "Steer failed");
      if (receipt.status === "accepted") return "accepted";
    }
  }
  const statusUrl = `${url}/${encodeURIComponent(clientMessageId)}${params}`;
  let retried = false;
  for (const delay of [0, 250, 750, 1_500, 3_000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const status = await request(statusUrl, { timeoutMs: 2_000 }).catch(() => null);
    if (!status?.ok) continue;
    const receipt = steerResponseSchema.safeParse(await status.json().catch(() => null));
    if (!receipt.success || receipt.data.client_message_id !== clientMessageId) continue;
    if (receipt.data.status === "accepted") return "accepted";
    if (receipt.data.status === "retryable" && !retried) {
      retried = true;
      const retry = await submit();
      const result = retry ? await retry.json().catch(() => null) : null;
      const confirmed = steerResponseSchema.safeParse(result);
      if (confirmed.success && confirmed.data.status === "accepted") return "accepted";
      if (confirmed.success && confirmed.data.status === "rejected" && retry) {
        throw queueError(result, "Steer failed", retry.status);
      }
    }
    if (receipt.data.status === "rejected") {
      throw queueError({ code: receipt.data.error_code, error: "The worker rejected the message" }, "Steer failed", 409);
    }
  }
  throw queueError({ code: "steer_unconfirmed" }, "Steer delivery could not be confirmed", 409);
}

export async function getSteerStatus(baseUrl: string, sessionId: string, id: string, cwd?: string): Promise<SteerDeliveryStatus> {
  const query = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/steer/${encodeURIComponent(id)}${query}`, { timeoutMs: 5_000 });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw queueError(data ?? {}, "Could not check steer delivery", res.status);
  const { steerResponseSchema } = await import("@pi-science/contracts");
  const receipt = parseWirePayload(data, steerResponseSchema, "Could not check steer delivery");
  if (receipt.client_message_id !== id) throw new Error("Steer receipt does not match the request");
  return receipt.status;
}

export async function checkQueueDelivery(baseUrl: string, sessionId: string, entryId: string, cwd: string): Promise<boolean> {
  const url = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(entryId)}/delivery?${new URLSearchParams({ cwd })}`;
  const response = await request(url);
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok !== true || typeof data.accepted !== "boolean") {
    throw queueError(data ?? {}, "Could not check queue delivery", response.status);
  }
  return data.accepted;
}

export async function getSessionQueue(
  baseUrl: string,
  sessionId: string,
  cwd?: string,
): Promise<SessionQueue> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/queue${params}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Read queue failed: ${res.statusText}`, res.status);
  const { sessionQueueSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.queue, sessionQueueSchema, "Read queue failed");
}

export async function enqueueSessionMessage(
  baseUrl: string,
  sessionId: string,
  message: string,
  clientMessageId: string,
  cwd?: string,
): Promise<QueuedMessage> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/queue${params}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, client_message_id: clientMessageId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Add to queue failed: ${res.statusText}`, res.status);
  const { queuedMessageSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.entry, queuedMessageSchema, "Add to queue failed");
}

export async function editQueuedMessage(
  baseUrl: string,
  sessionId: string,
  entryId: string,
  message: string,
  cwd?: string,
): Promise<QueuedMessage> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(
    `${baseUrl}/api/sessions/${sessionId}/queue/${encodeURIComponent(entryId)}${params}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Edit queued message failed: ${res.statusText}`, res.status);
  const { queuedMessageSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.entry, queuedMessageSchema, "Edit queued message failed");
}

export async function cancelQueuedMessage(
  baseUrl: string,
  sessionId: string,
  entryId: string,
  cwd?: string,
): Promise<QueuedMessage> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(
    `${baseUrl}/api/sessions/${sessionId}/queue/${encodeURIComponent(entryId)}${params}`,
    { method: "DELETE" },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Remove queued message failed: ${res.statusText}`, res.status);
  const { queuedMessageSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.entry, queuedMessageSchema, "Remove queued message failed");
}

export async function dispatchQueuedMessage(
  baseUrl: string,
  sessionId: string,
  entryId: string,
  cwd?: string,
): Promise<QueueDispatchReceipt> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(
    `${baseUrl}/api/sessions/${sessionId}/queue/${encodeURIComponent(entryId)}/dispatch${params}`,
    { method: "POST" },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Deliver queued message failed: ${res.statusText}`, res.status);
  const { queuedMessageSchema } = await import("@pi-science/contracts");
  const entry = parseWirePayload(data.entry, queuedMessageSchema, "Deliver queued message failed");
  return {
    entry,
    status: data.status === "indeterminate" || data.status === "pending" ? "indeterminate" : "accepted",
    ...(typeof data.error_code === "string" ? { error_code: data.error_code } : {}),
  };
}

export async function retryQueuedMessage(
  baseUrl: string,
  sessionId: string,
  entryId: string,
  cwd?: string,
): Promise<QueuedMessage> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(
    `${baseUrl}/api/sessions/${sessionId}/queue/${encodeURIComponent(entryId)}/retry${params}`,
    { method: "POST" },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Retry queued message failed: ${res.statusText}`, res.status);
  const { queuedMessageSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.entry, queuedMessageSchema, "Retry queued message failed");
}

export async function resumeSessionQueue(
  baseUrl: string,
  sessionId: string,
  cwd?: string,
): Promise<SessionQueue> {
  const params = cwd ? `?${new URLSearchParams({ cwd })}` : "";
  const res = await request(`${baseUrl}/api/sessions/${sessionId}/queue/resume${params}`, {
    method: "POST",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false)
    throw queueError(data, `Continue queue failed: ${res.statusText}`, res.status);
  const { sessionQueueSchema } = await import("@pi-science/contracts");
  return parseWirePayload(data.queue, sessionQueueSchema, "Continue queue failed");
}
