import { workspaceIdentity } from "../../support/workspace-identity.js";
import type { CoreSessionMetadata } from "../../storage/sqlite/core-session-command.js";
import { withWorkspaceAdmission } from "../workspace/workspace-lifecycle.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT,
  JsonlSessionRepo,
  NodeExecutionEnv,
  uuidv7,
} from "@earendil-works/pi-agent-core/node";
import {
  metadataRoot,
  readJson,
  withFileWriteLock,
  writeJsonAtomic,
  workspaceFile,
} from "../../storage/persistence.js";
import type { AgentRuntimeManager } from "./agent-runtime-manager.js";
import type { AgentRuntimeStartOptions } from "./worker/protocol.js";
import type { AgentCoreRuntimeClient } from "./agent-runtime-client.js";
import type { RuntimeEvent } from "./agent-runtime-types.js";
import { retrySessionDirectory } from "./workspace-session-identity.js";
import { promptOperationId } from "./agent-message.js";

/** Persist child ownership before any activation/admission; reopening uses the same v4 file. */
export async function openHiddenTask(
  manager: AgentRuntimeManager,
  key: string,
  options: AgentRuntimeStartOptions,
  parent: string,
  purpose: "subagent" | "research" | "review" = "subagent",
): Promise<AgentCoreRuntimeClient> {
  return withWorkspaceAdmission(options.cwd, () =>
    openHiddenTaskAdmitted(manager, key, options, parent, purpose),
  );
}

async function openHiddenTaskAdmitted(
  manager: AgentRuntimeManager,
  key: string,
  options: AgentRuntimeStartOptions,
  parent: string,
  purpose: "subagent" | "research" | "review",
): Promise<AgentCoreRuntimeClient> {
  if (manager.coreStore) {
    const cwd = workspaceIdentity(options.cwd);
    const metadata = await manager.coreStore.core<CoreSessionMetadata>(cwd, {
      action: "openHidden",
      sessionId: uuidv7(),
      taskKey: createHash("sha256").update(key).digest("hex"),
      ownership: { purpose, parentSessionId: parent },
    });
    return manager.start(key, {
      ...options,
      cwd,
      sessionId: metadata.id,
      parentSessionId: parent,
      deferActivation: true,
    });
  }
  const path = workspaceFile(
    options.cwd,
    `agent-task-links/${createHash("sha256").update(key).digest("hex")}.json`,
  );
  const sessionId = await withFileWriteLock(path, async () => {
    const saved = await readJson<{ sessionId?: string }>(path, {});
    if (saved.sessionId) return saved.sessionId;
    const env = new NodeExecutionEnv({ cwd: options.cwd });
    const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: options.sessionsRoot });
    try {
      const session = await retrySessionDirectory(() =>
        repo.create({ cwd: options.cwd, parentSessionId: parent }, BACKGROUND_CONTEXT),
      );
      const id = session.metadata.id;
      await session.close(BACKGROUND_CONTEXT);
      // The newly committed session already owns its path. Scanning the whole
      // directory here races with another parallel child's atomic .tmp rename.
      const target = session.metadata.path;
      if (!target) throw new Error("Hidden agent session has no transcript");
      await manager.registry.register(options.cwd, id, target, {
        purpose,
        parentSessionId: parent,
      });
      await writeJsonAtomic(path, { sessionId: id, parent, key });
      return id;
    } finally {
      await repo.close(BACKGROUND_CONTEXT);
      await env.cleanup(BACKGROUND_CONTEXT);
    }
  });
  return manager.start(key, {
    ...options,
    sessionId,
    parentSessionId: parent,
    deferActivation: true,
  });
}

export function hiddenSessionsRoot(cwd: string): string {
  return join(metadataRoot(cwd), "agent-sessions");
}

/** Listener registration precedes activation, including recovery of an already accepted child prompt. */
export async function runHiddenPrompt(
  runtime: AgentCoreRuntimeClient,
  message: string,
  clientId: string,
  deadline: number,
  observe?: (event: RuntimeEvent) => void,
): Promise<string> {
  return withWorkspaceAdmission(runtime.cwd, () =>
    runHiddenPromptAdmitted(runtime, message, clientId, deadline, observe),
  );
}

async function runHiddenPromptAdmitted(
  runtime: AgentCoreRuntimeClient,
  message: string,
  clientId: string,
  deadline: number,
  observe?: (event: RuntimeEvent) => void,
): Promise<string> {
  const assertDeadline = () => {
    if (deadline <= Date.now()) throw new Error("Hidden agent execution deadline exceeded");
  };
  assertDeadline();
  const expected = promptOperationId(runtime.sessionId, clientId);
  let cleanup = () => {};
  let finish!: (error?: Error) => void;
  const completed = new Promise<void>((resolve, reject) => {
    const event = (value: RuntimeEvent) => {
      observe?.(value);
      if (value.type === "operation.settled" && value.runId === expected)
        finish(
          value.status === "completed"
            ? undefined
            : new Error(
                deadline <= Date.now()
                  ? "Hidden agent execution deadline exceeded"
                  : `Child operation ${value.status}`,
              ),
        );
    };
    const exit = () => finish(new Error("Hidden agent worker exited"));
    const timer = setTimeout(
      () => {
        finish(new Error("Hidden agent execution deadline exceeded"));
        void runtime.sendCommand("abort").catch(() => undefined);
      },
      Math.max(1, deadline - Date.now()),
    );
    cleanup = () => {
      clearTimeout(timer);
      runtime.off("event", event);
      runtime.off("exit", exit);
    };
    finish = (error) => {
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    runtime.on("event", event);
    runtime.once("exit", exit);
  });
  // Install a rejection handler while asynchronous admission is still in flight.
  void completed.catch(() => undefined);
  try {
    const state = await runtime.sendCommand("get_state");
    assertDeadline();
    if (!state.success) throw new Error(state.error ?? "Unable to read child state");
    const data = state.data;
    if (!data) throw new Error("Child returned no state");
    if (!data.busy && data.lastResult?.operationId === expected)
      finish(
        data.lastResult.status === "completed"
          ? undefined
          : new Error(`Child operation ${data.lastResult.status}`),
      );
    else {
      if (data.busy && data.operation?.id !== expected)
        throw new Error("Child is executing another operation");
      const activation = await runtime.sendCommand("activate");
      assertDeadline();
      if (!activation.success) throw new Error(activation.error ?? "Unable to activate child");
      if (!data.busy) {
        const admitted = await runtime.sendCommand("prompt", {
          message,
          client_message_id: clientId,
        });
        if (!admitted.success) throw new Error(admitted.error ?? "Child rejected prompt");
        if (admitted.deduplicated) {
          const result = await runtime.sendCommand("get_operation_result", {
            operationId: expected,
          });
          const record = result.data;
          finish(
            record?.status === "completed"
              ? undefined
              : new Error(`Child operation ${record?.status ?? "has no result"}`),
          );
        }
      }
    }
    await completed;
    const history = await runtime.sendCommand("get_messages");
    if (!history.success) throw new Error(history.error ?? "Unable to read child result");
    const entries = (
      history.data as {
        messages: Array<{
          message: {
            role: string;
            client_message_id?: string;
            content: Array<{ type: string; text?: string }>;
            stopReason?: string;
            errorMessage?: string;
          };
        }>;
      }
    ).messages;
    const start = entries.findIndex(
      (entry) => entry.message.role === "user" && entry.message.client_message_id === clientId,
    );
    if (start < 0) throw new Error("Child prompt is missing from durable history");
    const next = entries.findIndex(
      (entry, index) => index > start && entry.message.role === "user",
    );
    const final = entries
      .slice(start + 1, next < 0 ? undefined : next)
      .findLast((entry) => entry.message.role === "assistant")?.message;
    if (!final || ["error", "aborted"].includes(final.stopReason ?? ""))
      throw new Error(final?.errorMessage ?? "Child did not complete successfully");
    const text = final.content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("");
    if (Buffer.byteLength(text) > 2_000_000) throw new Error("Hidden agent response exceeds 2 MB");
    return text;
  } finally {
    cleanup();
  }
}
