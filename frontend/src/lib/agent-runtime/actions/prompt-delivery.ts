/** Persisted request identity and optimistic delivery reconciliation. */
import type { ThreadBlock } from "../../../types/thread";
import { getClient, type PromptRequestStatus } from "../../client/pi-science-client";
import { dismissLocalPromptWait, isLocalPromptWaitDismissed, isPromptRequestClosed, localPromptRequests, promptRequestAttempt, removeLocalPromptRequest, updateLocalPromptRequest } from "../../client/prompt-request-cache";
import type { GetState, SetState } from "./types";

function applyPromptDeliveryStatus(
  get: GetState,
  set: SetState,
  clientMessageId: string,
  status: PromptRequestStatus,
): void {
  const current = get();
  let changed = false;
  const blocks: ThreadBlock[] = current.thread.blocks.flatMap((block) => {
    if (block.kind !== "user" || block.client_message_id !== clientMessageId || !block.deliveryStatus) return [block];
    changed = true;
    if (status.status === "persisted") {
      if (status.durable_message_id && current.thread.blocks.some((candidate) => candidate !== block && candidate.id === status.durable_message_id)) return [];
      return [{ ...block, id: status.durable_message_id ?? block.id, deliveryStatus: undefined }];
    }
    if (status.dismissed_at) return [];
    return [{
      ...block,
      deliveryStatus: status.status === "rejected" ? "rejected" as const
        : status.status === "indeterminate" ? "indeterminate" as const
          : "pending" as const,
    }];
  });
  const index: Record<string, number> = {};
  blocks.forEach((block, position) => { index[block.id] = position; });
  const needsDismissal = status.status === "indeterminate" && !status.dismissed_at;
  const isCurrentDismissal = current.promptRequestToDismiss === clientMessageId;
  const notice = needsDismissal ? "indeterminate"
    : status.status === "pending" || status.status === "accepted" ? "pending"
      : null;
  set({
    ...(changed ? { thread: { ...current.thread, blocks, index } } : {}),
    ...(needsDismissal ? { promptRequestToDismiss: clientMessageId }
      : isCurrentDismissal && notice === null ? { promptRequestToDismiss: null } : {}),
    ...(!current.promptRequestToDismiss || needsDismissal || isCurrentDismissal
      ? { promptDeliveryNotice: notice }
      : {}),
  });
}
export function endLocalPromptWait(
  get: GetState,
  set: SetState,
  cwd: string,
  sessionId: string,
  id: string,
): PromptRequestStatus {
  dismissLocalPromptWait(cwd, sessionId, id);
  const status = { status: "indeterminate", client_message_id: id, dismissed_at: new Date().toISOString() } as const;
  if (get().cwd === cwd && get().activeSessionId === sessionId) {
    applyPromptDeliveryStatus(get, set, id, status);
  }
  return status;
}

export function updateOptimisticStatus(
  get: GetState,
  set: SetState,
  status: PromptRequestStatus,
  scope: { cwd: string; sessionId: string; attempt?: string | null },
): void {
  const { cwd, sessionId, attempt } = scope;
  const id = status.client_message_id;
  if (status.dismissed_at && status.status !== "persisted") {
    removeLocalPromptRequest(id);
    if (get().cwd === cwd && get().activeSessionId === sessionId) {
      applyPromptDeliveryStatus(get, set, id, status);
    }
    return;
  }
  const isStale = () => status.status !== "persisted" &&
    (isLocalPromptWaitDismissed(cwd, sessionId, id) || isPromptRequestClosed(id) || (attempt !== undefined && attempt !== promptRequestAttempt(id)));
  if (isStale()) return;
  const saved = updateLocalPromptRequest(id, { status: status.status }, attempt, scope);
  if (isStale()) return;
  if (get().cwd === cwd && get().activeSessionId === sessionId) {
    applyPromptDeliveryStatus(get, set, id, saved ? { ...status, status: saved.status } : status);
  }
}
export async function restorePendingPromptRequests(
  client: ReturnType<typeof getClient>,
  cwd: string,
  sessionId: string,
  getState: GetState,
  setState: SetState,
): Promise<void> {
  const records = localPromptRequests(cwd, sessionId);
  for (const record of records) {
    if (getState().cwd !== cwd || getState().activeSessionId !== sessionId) return;
    try {
      const status = await client.getPromptRequestStatus(sessionId, record.clientMessageId, cwd);
      updateOptimisticStatus(getState, setState, status, { cwd, sessionId, attempt: record.attempt ?? null });
      if (getState().cwd !== cwd || getState().activeSessionId !== sessionId) return;
      if (status.status === "pending" || status.status === "accepted") {
        void monitorPromptRequest(client, cwd, sessionId, record.clientMessageId, getState, setState);
      }
    } catch {
      const status: PromptRequestStatus = {
        status: record.status === "persisted" ? "accepted" : record.status,
        client_message_id: record.clientMessageId,
      };
      if (getState().cwd !== cwd || getState().activeSessionId !== sessionId) return;
      updateOptimisticStatus(getState, setState, status, { cwd, sessionId, attempt: record.attempt ?? null });
    }
  }
}

export async function monitorPromptRequest(
  client: ReturnType<typeof getClient>,
  cwd: string,
  sessionId: string,
  clientMessageId: string,
  get: GetState,
  set: SetState,
): Promise<void> {
  const generation = promptRequestAttempt(clientMessageId);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const current = get();
    if (current.cwd !== cwd || current.activeSessionId !== sessionId || generation !== promptRequestAttempt(clientMessageId)) return;
    try {
      const status = await client.getPromptRequestStatus(sessionId, clientMessageId, cwd);
      updateOptimisticStatus(get, set, status, { cwd, sessionId, attempt: generation });
      if (status.status === "persisted" || status.status === "rejected" || status.status === "indeterminate") return;
    } catch {
      // Keep the stored ID and current visual state; a later connect can
      // resume status reconciliation without copying prompt text locally.
    }
  }
}
