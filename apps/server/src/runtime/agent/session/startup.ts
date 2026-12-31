import { sessionApprovalPath } from "../../sandbox/session-approval.js";
import type { CreateSessionRequest } from "@pi-science/contracts";
import {
  withWorkspaceAdmission,
  WorkspaceLifecycleBusyError,
} from "../../workspace/workspace-lifecycle.js";
import type { PiConfig } from "@pi-science/contracts";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { observeAgentEvent } from "../../events/agent-event-observer.js";
import { metadataRoot, readJson, writeJsonAtomic } from "../../../storage/persistence.js";
import type { AgentCoreRuntimeClient } from "../agent-runtime-client.js";
import type { RuntimeResult } from "../agent-runtime-types.js";
import { seedWorkspaceAssets } from "../runtime-config.js";
import type { Live } from "./types.js";
import { agentModels } from "../worker/agent-models.js";
import { canonicalRuntimeModelRef } from "../model-ref.js";
import {
  identity,
  OPERATION_PROGRESS_EVENTS,
  configPath,
  splitModel,
  thinking,
  failed,
} from "./identity.js";
import { finishPendingReload } from "./lifecycle.js";
import { globalSkillPolicy } from "./resource-policy.js";

import type { SessionContext } from "./context.js";

export type SessionStartupContext = Pick<
  SessionContext,
  | "approvalRetirements"
  | "attach"
  | "beforeStart"
  | "credentialEnvNames"
  | "events"
  | "executions"
  | "hooks"
  | "live"
  | "manager"
  | "notificationHandoffs"
  | "opening"
  | "open"
  | "recover"
  | "recoveryAttempts"
  | "recoveryTimers"
  | "registry"
  | "repository"
  | "scheduleWatchdog"
  | "stopForReload"
  | "stopping"
  | "turns"
  | "workerEnvironment"
  | "withMutation"
>;

export async function create(
  context: SessionStartupContext,
  cwd: string,
  config: PiConfig,
  initialApproval?: CreateSessionRequest["initialApproval"],
): Promise<{ id: string } | { error: string; code: string }> {
  try {
    return await withWorkspaceAdmission(cwd, () =>
      createAdmitted(context, cwd, config, initialApproval),
    );
  } catch (error) {
    if (error instanceof WorkspaceLifecycleBusyError) return { error: error.message, code: "busy" };
    throw error;
  }
}

export async function createAdmitted(
  context: SessionStartupContext,
  cwd: string,
  config: PiConfig,
  initialApproval?: CreateSessionRequest["initialApproval"],
): Promise<{ id: string } | { error: string; code: string }> {
  const model = splitModel(config.model);
  if (!model)
    return {
      error: "An agent-core session requires a provider/model setting",
      code: "invalid_model",
    };
  try {
    await context.beforeStart?.(cwd);
    seedWorkspaceAssets(cwd);
    const key = randomUUID();
    const runtime = await context.manager.start(key, {
      cwd,
      sessionsRoot: join(metadataRoot(cwd), "agent-sessions"),
      initialApproval,
      model,
      thinking: thinking(config.thinking),
      settings: config,
      prompt: { mode: "interactive" },
      skillPaths: config.skills,
      skillPolicy: await globalSkillPolicy(),
      env: await context.workerEnvironment(cwd),
      credentialEnvNames: await context.credentialEnvNames(cwd),
      deferActivation: true,
    });
    try {
      await writeJsonAtomic(configPath(cwd, runtime.sessionId), {
        skills: config.skills,
        model_context_window_override: config.model_context_window_override,
      });
      const path = await context.repository.findPath(cwd, runtime.sessionId);
      if (!path) throw new Error("created agent session has no durable transcript");
      await context.registry.register(cwd, runtime.sessionId, path);
      await context.attach(key, runtime, config.model!, config.thinking ?? null, config);
      return { id: runtime.sessionId };
    } catch (error) {
      await context.manager.stop(key);
      context.live.delete(identity(cwd, runtime.sessionId));
      const path = await context.repository.findPath(cwd, runtime.sessionId);
      if (path) {
        await context.registry.markDeleted(cwd, runtime.sessionId, path);
        await unlink(path);
      }
      await unlink(configPath(cwd, runtime.sessionId)).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code !== "ENOENT") throw failure;
      });
      await unlink(await sessionApprovalPath(cwd, runtime.sessionId)).catch(
        (failure: NodeJS.ErrnoException) => {
          if (failure.code !== "ENOENT") throw failure;
        },
      );
      throw error;
    }
  } catch (error) {
    return { error: String(error), code: "spawn_failed" };
  }
}

async function recoverAfterExit(
  context: SessionStartupContext,
  item: Live,
  retryMs = 1_000,
): Promise<void> {
  const { runtime } = item;
  const key = identity(runtime.cwd, runtime.sessionId);
  await runtime.waitForExecutionAdmissions();
  if (context.stopping || item.suppressRecovery || context.live.has(key)) return;
  let pending: boolean;
  try {
    pending = Boolean(
      item.expectedOperationId ||
        runtime.hasActiveExecutions ||
        runtime.hasReadyExecutionNotifications ||
        runtime.hasRecoveringExecutionNotifications ||
        (await context.executions.pendingBackgroundNotifications(runtime.cwd, runtime.sessionId))
          .length,
    );
  } catch (error) {
    if (
      context.stopping ||
      item.suppressRecovery ||
      context.live.has(key) ||
      context.recoveryTimers.has(key)
    )
      return;
    console.warn("Could not check background work after worker exit", error);
    const timer = setTimeout(() => {
      context.recoveryTimers.delete(key);
      void recoverAfterExit(context, item, Math.min(retryMs * 2, 15_000));
    }, retryMs);
    timer.unref();
    context.recoveryTimers.set(key, timer);
    return;
  }
  if (pending) await context.recover(item);
}

export async function attach(
  context: SessionStartupContext,
  key: string,
  runtime: AgentCoreRuntimeClient,
  model: string,
  level: string | null,
  config: PiConfig,
): Promise<Live> {
  const item: Live = {
    key,
    runtime,
    busy: false,
    restartPending: false,
    model,
    thinking: level,
    config,
    eventSequence: 0,
    lastProgressAt: Date.now(),
  };
  context.live.set(identity(runtime.cwd, runtime.sessionId), item);
  const finishReload = () => {
    if (item.restartPending)
      void finishPendingReload(context, item).catch((error) =>
        context.events.publish(runtime.cwd, runtime.sessionId, {
          type: "error",
          message: `Settings reload failed: ${String(error)}`,
        }),
      );
  };
  runtime.on("tasksIdle", finishReload);
  runtime.on("event", (event) => {
    if (typeof event.runtime_sequence === "number") item.eventSequence = event.runtime_sequence;
    if (
      event.type === "operation.started" &&
      typeof event.runId === "string" &&
      item.expectedOperationId !== event.runId
    ) {
      item.expectedOperationId = event.runId;
      item.lastProgressAt = Date.now();
      item.interactionWaitStartedAt = undefined;
    }
    if (event.runId === item.expectedOperationId && OPERATION_PROGRESS_EVENTS.has(event.type)) {
      item.lastProgressAt = Date.now();
      if (item.interactionWaitStartedAt !== undefined)
        item.interactionWaitStartedAt = item.lastProgressAt;
    }
    if (event.type === "interaction.requested") item.interactionWaitStartedAt ??= Date.now();
    if (event.type === "operation.settled") {
      item.expectedOperationId = undefined;
      item.interactionWaitStartedAt = undefined;
      context.recoveryAttempts.delete(identity(runtime.cwd, runtime.sessionId));
    }
    context.scheduleWatchdog(item);
  });
  context.events.bind(runtime.cwd, runtime, {
    activeSessionId: () => runtime.sessionId,
    startupMs: runtime.startupMs ?? undefined,
    observe: async (event, sessionId, turn) => {
      context.hooks.observe?.(runtime.cwd, sessionId, event);
      await observeAgentEvent(
        runtime.cwd,
        item.model,
        event,
        sessionId,
        (payload) => context.events.publish(runtime.cwd, sessionId, payload),
        context.executions,
      );
      if (await context.turns.observe(runtime.cwd, sessionId, event, turn)) {
        context.hooks.settled?.(runtime.cwd, sessionId, String(event.runId), String(event.status));
      }
      if (["message.completed", "tool.completed", "operation.settled"].includes(event.type)) {
        const stats = await context.repository.stats(runtime.cwd, sessionId);
        if (stats)
          await context.events.publish(runtime.cwd, sessionId, {
            type: "session.stats",
            sessionId,
            stats: (await context.hooks.stats?.(runtime.cwd, sessionId, stats)) ?? stats,
          });
      }
    },
    onBusy: (busy) => {
      item.busy = busy;
      context.scheduleWatchdog(item);
      if (!busy) finishReload();
    },
    onExit: () => {
      if (item.watchdog) clearTimeout(item.watchdog);
      if (context.live.get(identity(runtime.cwd, runtime.sessionId)) === item)
        context.live.delete(identity(runtime.cwd, runtime.sessionId));
      if (item.suppressRecovery || context.stopping) return;
      if (
        item.expectedOperationId ||
        runtime.hasActiveExecutions ||
        runtime.hasReadyExecutionNotifications ||
        runtime.hasRecoveringExecutionNotifications
      )
        context.events.expectExit(runtime);
      queueMicrotask(() => {
        void recoverAfterExit(context, item);
      });
    },
  });
  try {
    // No drive or recovery starts until this snapshot has been applied. All
    // subsequent state changes arrive through the already-bound event stream.
    const snapshot = await runtime.sendCommand("get_state");
    if (!snapshot.success) throw new Error(String(snapshot.error));
    const data = snapshot.data;
    if (!data) throw new Error("Worker returned no snapshot");
    item.busy = Boolean(data.busy);
    item.expectedOperationId = data.operation?.id;
    item.lastProgressAt = Date.now(); // The deferred worker has not started driving yet.
    if (data.pendingInteraction) item.interactionWaitStartedAt = Date.now();
    if (data.model) item.model = `${data.model.provider}/${data.model.modelId}`;
    if (data.thinkingLevel) item.thinking = data.thinkingLevel;
    if (
      !data.busy &&
      data.lastResult &&
      (await context.turns.unfinished(runtime.cwd, runtime.sessionId, data.lastResult.operationId))
    ) {
      runtime.emit("event", {
        type: "operation.started",
        runId: data.lastResult.operationId,
        turnId: data.lastResult.operationId,
        recovery: true,
      });
      runtime.emit("event", {
        type: "operation.settled",
        runId: data.lastResult.operationId,
        status: data.lastResult.status,
        recovery: true,
      });
    }
    const activated = await runtime.sendCommand("activate");
    if (!activated.success) throw new Error(String(activated.error));
    item.idlePhase = "ready";
    const sessionKey = identity(runtime.cwd, runtime.sessionId);
    const recoveryTimer = context.recoveryTimers.get(sessionKey);
    if (recoveryTimer) clearTimeout(recoveryTimer);
    context.recoveryTimers.delete(sessionKey);
    context.notificationHandoffs.delete(sessionKey);
    context.scheduleWatchdog(item);
  } catch (error) {
    item.suppressRecovery = true;
    context.events.expectExit(runtime);
    await context.manager.stop(key);
    context.live.delete(identity(runtime.cwd, runtime.sessionId));
    throw error;
  }
  return item;
}

export async function open(
  context: SessionStartupContext,
  cwd: string,
  sessionId: string,
  config: PiConfig,
): Promise<Live | RuntimeResult> {
  if ((await context.registry.get(cwd, sessionId))?.state === "deleted")
    return { success: false, code: "not_found", error: "session was deleted" };
  const key = identity(cwd, sessionId);
  if (context.approvalRetirements.has(key))
    return {
      success: false,
      code: "permission_transition_failed",
      error: "Retry the approval change to finish revoking old capabilities",
    };
  const retirement = context.manager.finishIdleRetirement(cwd, sessionId);
  if (retirement) await retirement;
  // attach() exposes the live record while binding. Even abort must wait for
  // activation before it can change a recovered operation's lifecycle.
  const pending = context.opening.get(key);
  if (pending) return pending;
  const current = context.live.get(key);
  if (current && !current.runtime.isClosed) return current;
  const started = openOnce(context, cwd, sessionId, config);
  context.opening.set(key, started);
  try {
    return await started;
  } finally {
    if (context.opening.get(key) === started) context.opening.delete(key);
  }
}

type OpenModelRef = { provider: string; modelId: string };
type OpenModelCatalog = Pick<ReturnType<typeof agentModels>, "getModel" | "getAvailable">;

/** Pick a model the current catalog can resolve. A renamed or retired model in
 * durable state must not block opening a session: fall back to the requested
 * default, then to the first available catalog entry, so the worker can adopt
 * the replacement and commit it to the lane. */
export async function resolveOpenModel(
  persisted: OpenModelRef | null | undefined,
  requested: OpenModelRef | null | undefined,
  models: OpenModelCatalog = agentModels(),
): Promise<OpenModelRef | null> {
  const canonical = (ref: OpenModelRef | null | undefined) =>
    ref ? splitModel(canonicalRuntimeModelRef(`${ref.provider}/${ref.modelId}`)) : null;
  const usable = (ref: OpenModelRef | null) =>
    ref && models.getModel(ref.provider, ref.modelId) ? ref : null;
  const persistedModel = canonical(persisted);
  // A caller-selected model is never silently rewritten while the session has
  // no durable selection; the worker and route validate that explicit choice.
  if (!persistedModel) return canonical(requested);
  if (usable(persistedModel)) return persistedModel;
  const requestedModel = usable(canonical(requested));
  if (requestedModel) return requestedModel;
  const first = (await models.getAvailable())[0];
  return first ? { provider: first.provider, modelId: first.id } : null;
}

export async function openOnce(
  context: SessionStartupContext,
  cwd: string,
  sessionId: string,
  config: PiConfig,
): Promise<Live | RuntimeResult> {
  const key = identity(cwd, sessionId);
  const path = await context.repository.findPath(cwd, sessionId);
  if (!path)
    return { success: false, code: "not_found", error: "session not found in this workspace" };
  const saved = await readJson<Pick<PiConfig, "skills" | "model_context_window_override"> | null>(
    configPath(cwd, sessionId),
    null,
  );
  const persisted = await context.repository.configuration(cwd, sessionId);
  // Legacy sessions without a lane model inherit the current default until
  // Core persists a model. A saved model removed by an upstream rename must
  // not make the session unopenable: prefer the requested/default model, then
  // any available model, so the worker can adopt it and persist the change.
  const model = await resolveOpenModel(persisted?.model, splitModel(config.model));
  if (!model)
    return {
      success: false,
      code: "invalid_model",
      error: "No available model; configure a provider before opening this session",
    };
  try {
    await context.beforeStart?.(cwd);
    seedWorkspaceAssets(cwd);
    await context.registry.register(cwd, sessionId, path);
    const runtime = await context.manager.start(key, {
      cwd,
      sessionId,
      sessionsRoot: join(metadataRoot(cwd), "agent-sessions"),
      model,
      thinking: thinking(persisted?.thinkingLevel ?? config.thinking),
      settings: {
        ...config,
        model_context_window_override:
          config.model_context_window_override?.model === `${model.provider}/${model.modelId}`
            ? config.model_context_window_override
            : saved?.model_context_window_override,
      },
      prompt: { mode: "interactive" },

      skillPaths: saved?.skills ?? config.skills,
      skillPolicy: await globalSkillPolicy(),
      env: await context.workerEnvironment(cwd),
      credentialEnvNames: await context.credentialEnvNames(cwd),
      deferActivation: true,
    });
    return await context.attach(
      key,
      runtime,
      `${model.provider}/${model.modelId}`,
      persisted?.thinkingLevel ?? config.thinking ?? null,
      config,
    );
  } catch (error) {
    return failed(error);
  }
}
