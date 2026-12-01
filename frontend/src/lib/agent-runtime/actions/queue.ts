import { DELIVERY_RECOVERY_CHANGED, removeLocalPromptRequest, saveSteerRequest, updateLocalPromptRequest } from "../../client/prompt-request-cache";
/** Steer delivery and the durable follow-up queue. Both are session-scoped
 *  requests: a late reply is dropped when the user has moved elsewhere. */
import { v4 as uuidv4 } from "uuid";
import type { QueuedMessage } from "@pi-science/contracts";
import { getClient } from "../../client/pi-science-client";
import type { RuntimeState } from "../types";
import type { GetState, SetState } from "./types";

interface QueueSnapshot {
  entries: QueuedMessage[];
  paused: boolean;
}

export function createQueueActions(set: SetState, get: GetState): Pick<RuntimeState, "sendSteer" | "enqueueMessage" | "loadQueue" | "editQueuedMessage" | "cancelQueuedMessage" | "retryQueuedMessage" | "resumeQueue" | "dispatchQueuedMessage"> {
  const apply = (cwd: string, sessionId: string, snapshot: QueueSnapshot) => {
    const current = get();
    if (current.cwd !== cwd || current.activeSessionId !== sessionId) return;
    set({
      queueSessionId: sessionId,
      queuedMessages: snapshot.entries,
      queuePaused: snapshot.paused,

    });
  };

  const session = () => {
    const { activeSessionId, cwd } = get();
    if (!activeSessionId) throw new Error("No active conversation");
    return { sessionId: activeSessionId, cwd };
  };

  return {
    sendSteer: async (message: string, clientMessageId?: string) => {
      const { sessionId, cwd } = session();
      const id = clientMessageId ?? uuidv4();
      const recovery = saveSteerRequest(cwd, sessionId, id, message);
      if (recovery === "already_persisted") return;
      if (recovery !== "stored") throw new Error("Could not save the Steer recovery ID");
      try {
        await getClient().sendSteer(sessionId, message, id, cwd);
        removeLocalPromptRequest(id);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (!code || code === "steer_unconfirmed") updateLocalPromptRequest(id, { status: "indeterminate" });
        else removeLocalPromptRequest(id);
        throw error;
      } finally {
        window.dispatchEvent(new Event(DELIVERY_RECOVERY_CHANGED));
      }
    },
    enqueueMessage: async (message: string, clientMessageId?: string) => {
      const { sessionId, cwd } = session();
      await getClient().enqueueMessage(sessionId, message, clientMessageId ?? uuidv4(), cwd);
      await get().loadQueue();
    },
    loadQueue: async () => {
      const { activeSessionId, cwd } = get();
      if (!activeSessionId) {
        set({ queuedMessages: [], queueSessionId: null, queuePaused: false });
        return;
      }
      // The queue is advisory for rendering; a failed read must not break the
      // composer. User actions report their own failures.
      const snapshot = await getClient().getSessionQueue(activeSessionId, cwd).catch(() => null);
      if (snapshot) apply(cwd, activeSessionId, snapshot);
    },
    editQueuedMessage: async (entryId: string, text: string) => {
      const { sessionId, cwd } = session();
      await getClient().editQueuedMessage(sessionId, entryId, text, cwd);
      await get().loadQueue();
    },
    cancelQueuedMessage: async (entryId: string) => {
      const { sessionId, cwd } = session();
      await getClient().cancelQueuedMessage(sessionId, entryId, cwd);
      await get().loadQueue();
    },
    dispatchQueuedMessage: async (entryId: string) => {
      const { sessionId, cwd } = session();
      const receipt = await getClient().dispatchQueuedMessage(sessionId, entryId, cwd);
      await get().loadQueue();
      return receipt.status;
    },
    retryQueuedMessage: async (entryId: string) => {
      const { sessionId, cwd } = session();
      await getClient().retryQueuedMessage(sessionId, entryId, cwd);
      await get().loadQueue();
    },
    resumeQueue: async () => {
      const { sessionId, cwd } = session();
      const snapshot = await getClient().resumeQueue(sessionId, cwd);
      apply(cwd, sessionId, snapshot);
    },
  };
}
