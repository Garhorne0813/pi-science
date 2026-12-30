import { workspaceIdentity } from "../workspace-session-identity.js";
import { withWorkspaceAdmission } from "../../workspace/workspace-lifecycle.js";
import type { PiConfig, SessionState, SessionStats } from "@pi-science/contracts";
import { unlink } from "node:fs/promises";
import { ModelConfigService } from "../../../model-config/model-config-service.js";
import { readJson, writeJsonAtomic } from "../../../storage/persistence.js";
import type { RuntimeResult } from "../agent-runtime-types.js";
import type { Live } from "./types.js";
import { identity, configPath, failed } from "./identity.js";
import { canonicalRuntimeModelRef } from "../model-ref.js";
import type { SessionContext } from "./context.js";

export type SessionLifecycleContext = Pick<
  SessionContext,
  | "approvalRetirements"
  | "command"
  | "events"
  | "hooks"
  | "live"
  | "manager"
  | "notificationHandoffs"
  | "open"
  | "opening"
  | "recovering"
  | "recoveryTimers"
  | "registry"
  | "repository"
  | "stopForReload"
  | "stopping"
  | "withMutation"
>;

type ReloadContext = Pick<
  SessionLifecycleContext,
  "live" | "notificationHandoffs" | "open" | "stopping" | "stopForReload" | "withMutation"
> & { manager: Pick<SessionLifecycleContext["manager"], "hasActiveTasks"> };

function rememberNotificationHandoff(
  context: Pick<SessionLifecycleContext, "notificationHandoffs">,
  item: Live,
): void {
  if (!item.runtime.hasPendingExecutionNotifications) return;
  const { cwd, sessionId, modelConfigRevision } = item.runtime;
  context.notificationHandoffs.set(identity(cwd, sessionId), {
    cwd,
    sessionId,
    config: item.config,
    modelRevision: modelConfigRevision,
  });
}

async function reopenNotificationHandoff(context: ReloadContext, key: string, revision: number) {
  const handoff = context.notificationHandoffs.get(key);
  if (!handoff || context.stopping || context.live.has(key) || handoff.modelRevision === revision)
    return;
  const reopened = await context.open(handoff.cwd, handoff.sessionId, handoff.config);
  if (!("success" in reopened)) {
    context.notificationHandoffs.delete(key);
  } else if (reopened.code === "not_found") {
    context.notificationHandoffs.delete(key);
  } else if (!reopened.success) {
    throw new Error(reopened.error ?? "Could not reopen session for background replies");
  }
}

export async function finishPendingReload(context: ReloadContext, item: Live): Promise<void> {
  const { cwd, sessionId } = item.runtime;
  const key = identity(cwd, sessionId);
  const eligible = (refreshModel: boolean) =>
    !context.stopping &&
    item.restartPending &&
    !item.runtime.isClosed &&
    context.live.get(key) === item &&
    !context.manager.hasActiveTasks(item.runtime, !refreshModel);
  if (!eligible(true)) return;
  await context.withMutation(cwd, sessionId, async () => {
    const revision = new ModelConfigService().readSync().revision;
    const refreshModel = item.runtime.modelConfigRevision !== revision;
    if (!eligible(refreshModel)) return;
    // The task can release its notification hold just after admitting its
    // reply and before the worker publishes the operation-started event.
    const snapshot = await item.runtime.sendCommand("get_state").catch(failed);
    if (
      snapshot.success &&
      snapshot.data &&
      !snapshot.data.busy &&
      !snapshot.data.pendingInteraction &&
      !snapshot.data.queues?.length &&
      eligible(refreshModel)
    ) {
      const handoff = refreshModel && item.runtime.hasPendingExecutionNotifications;
      await context.stopForReload(item, handoff);
      if (handoff) await reopenNotificationHandoff(context, key, revision);
    }
  });
}

export async function reloadConfiguration(
  context: ReloadContext & Pick<SessionLifecycleContext, "opening">,
  cwd?: string,
): Promise<void> {
  const prefix = cwd === undefined ? undefined : workspaceIdentity(cwd) + "\0";
  const affected = (key: string) => prefix === undefined || key.startsWith(prefix);
  await Promise.allSettled(
    [...context.opening].filter(([key]) => affected(key)).map(([, opening]) => opening),
  );
  const live = [...context.live].filter(([key]) => affected(key)).map(([, item]) => item);
  const revision = new ModelConfigService().readSync().revision;
  const handoffs = [...context.notificationHandoffs].filter(([key]) => affected(key));
  const results = await Promise.allSettled([
    ...live.map((item) => {
      item.restartPending = true;
      return finishPendingReload(context, item);
    }),
    ...handoffs
      .filter(([key]) => !context.live.has(key))
      .map(([key, handoff]) =>
        context.withMutation(handoff.cwd, handoff.sessionId, () =>
          reopenNotificationHandoff(context, key, revision),
        ),
      ),
  ]);
  const rejection = results.find((result) => result.status === "rejected");
  if (rejection) throw rejection.reason;
}

export async function retireIdleWorker(
  context: SessionLifecycleContext,
  runtime: Live["runtime"],
  retireIfIdle: (beforeShutdown: () => boolean) => Promise<void>,
): Promise<void> {
  const { cwd, sessionId } = runtime;
  const key = identity(cwd, sessionId);
  await context.withMutation(cwd, sessionId, async () => {
    const item = context.live.get(key);
    if (
      context.stopping ||
      context.opening.has(key) ||
      context.approvalRetirements.has(key) ||
      item?.runtime !== runtime ||
      item.idlePhase !== "ready" ||
      item.busy ||
      item.expectedOperationId
    )
      return;
    await retireIfIdle(() => {
      if (
        context.stopping ||
        context.live.get(key) !== item ||
        item.busy ||
        item.expectedOperationId
      )
        return false;
      rememberNotificationHandoff(context, item);
      item.idlePhase = "retiring";
      item.suppressRecovery = true;
      context.events.expectExit(runtime);
      return true;
    });
  });
}

export async function stopForReload(
  context: SessionLifecycleContext,
  item: Live,
  handoffNotifications = false,
): Promise<void> {
  if (context.live.get(identity(item.runtime.cwd, item.runtime.sessionId)) !== item) return;
  if (
    !item.runtime.isClosed &&
    context.manager.hasActiveTasks(item.runtime, !handoffNotifications)
  ) {
    item.restartPending = true;
    return;
  }
  rememberNotificationHandoff(context, item);
  item.restartPending = false;
  item.suppressRecovery = true;
  if (item.watchdog) clearTimeout(item.watchdog);
  context.events.expectExit(item.runtime);
  await context.manager.stop(item.key);
  context.live.delete(identity(item.runtime.cwd, item.runtime.sessionId));
}

export async function resume(
  context: SessionLifecycleContext,
  cwd: string,
  sessionId: string,
  config: PiConfig,
): Promise<RuntimeResult> {
  return context.command(cwd, sessionId, "get_state", {}, config);
}

export async function state(
  context: SessionLifecycleContext,
  cwd: string,
  sessionId: string,
  config: PiConfig,
  signal?: AbortSignal,
): Promise<SessionState | { error: string; code: string }> {
  if ((await context.registry.get(cwd, sessionId))?.state === "deleted")
    return { error: "session was deleted", code: "not_found" };
  const current = context.live.get(identity(cwd, sessionId));
  if (!current || current.runtime.isClosed || current.idlePhase === "retiring") {
    if (!(await context.repository.findPath(cwd, sessionId)))
      return { error: "session not found in this workspace", code: "not_found" };
    const saved = await context.repository.configuration(cwd, sessionId);
    const facts = await context.repository.runtimeState(cwd, sessionId);
    const savedModel = saved?.model ? `${saved.model.provider}/${saved.model.modelId}` : null;
    return {
      id: sessionId,
      cwd,
      is_streaming: false,
      is_compacting: false,
      pending_message_count: 0,
      // Report the current catalog identity for renamed models; the lane keeps
      // the old ID until the next open adopts and persists the replacement.
      model: savedModel ? canonicalRuntimeModelRef(savedModel) : (config.model ?? null),
      thinking: saved?.thinkingLevel ?? config.thinking ?? null,
      ...facts,
    };
  }
  const result = await (
    signal
      ? current.runtime.sendCommand("get_state", undefined, undefined, signal)
      : current.runtime.sendCommand("get_state")
  ).catch(failed);
  if (!result.success) return { error: String(result.error), code: String(result.code) };
  const data = result.data;
  if (!data) return { error: "Worker returned no snapshot", code: "invalid_ipc" };
  const model = data.model;
  const operation = data.operation;
  return {
    id: sessionId,
    cwd,
    is_streaming: Boolean(data.busy),
    is_compacting: operation?.kind === "compaction",
    pending_message_count: Array.isArray(data.queues) ? data.queues.length : 0,
    mcp_diagnostics: data.mcpDiagnostics ?? [],
    model: model?.provider && model.modelId ? `${model.provider}/${model.modelId}` : current.model,
    thinking: typeof data.thinkingLevel === "string" ? data.thinkingLevel : current.thinking,
    context_tokens: typeof data.context_tokens === "number" ? data.context_tokens : null,
    context_window: typeof data.context_window === "number" ? data.context_window : null,
    context_percent: typeof data.context_percent === "number" ? data.context_percent : null,
    compaction_enabled: data.compaction.enabled,
    compaction_threshold_percent:
      typeof data.compaction_threshold_percent === "number"
        ? data.compaction_threshold_percent
        : null,
  };
}

export async function fork(
  context: SessionLifecycleContext,
  cwd: string,
  sessionId: string,
  entryId: string | undefined,
  config: PiConfig,
): Promise<RuntimeResult> {
  return withWorkspaceAdmission(cwd, () =>
    forkAdmitted(context, cwd, sessionId, entryId, config),
  ).catch(failed);
}

export async function forkAdmitted(
  context: SessionLifecycleContext,
  cwd: string,
  sessionId: string,
  entryId: string | undefined,
  config: PiConfig,
): Promise<RuntimeResult> {
  const result = await context.command(
    cwd,
    sessionId,
    entryId ? "fork" : "clone",
    entryId ? { entryId } : {},
    config,
  );
  if (result.success && typeof result.sessionId === "string") {
    const saved = await readJson<Pick<PiConfig, "skills" | "model_context_window_override"> | null>(
      configPath(cwd, sessionId),
      null,
    );
    await writeJsonAtomic(configPath(cwd, result.sessionId), {
      skills: saved?.skills ?? config.skills,
      model_context_window_override:
        saved?.model_context_window_override ?? config.model_context_window_override,
    });
    const path = await context.repository.findPath(cwd, result.sessionId);
    if (path) await context.registry.register(cwd, result.sessionId, path);
  }
  return result;
}

export async function stats(
  context: SessionLifecycleContext,
  cwd: string,
  sessionId: string,
): Promise<{ stats: SessionStats } | { error: string; code: string }> {
  const stats = await context.repository.stats(cwd, sessionId);
  return stats
    ? { stats: (await context.hooks.stats?.(cwd, sessionId, stats)) ?? stats }
    : { error: "session not found in this workspace", code: "not_found" };
}

type DeleteSessionContext = SessionLifecycleContext & Pick<SessionContext, "server">;

export async function deleteSession(
  context: DeleteSessionContext,
  cwd: string,
  sessionId: string,
): Promise<RuntimeResult> {
  return context.withMutation(cwd, sessionId, () => deleteOnce(context, cwd, sessionId));
}

export async function deleteOnce(
  context: DeleteSessionContext,
  cwd: string,
  sessionId: string,
): Promise<RuntimeResult> {
  const key = identity(cwd, sessionId);
  if (context.approvalRetirements.has(key))
    return {
      success: false,
      code: "permission_transition_failed",
      error: "Finish capability revocation before deleting the session",
    };
  const live = context.live.get(key);
  if (live && context.manager.hasActiveTasks(live.runtime))
    return {
      success: false,
      code: "busy",
      error: "cannot delete a conversation while it is running",
    };
  if (live && !live.runtime.isClosed) {
    const snapshot = await live.runtime.sendCommand("get_state").catch(failed);
    if (!snapshot.success) return snapshot;
    if (snapshot.data?.busy || context.manager.hasActiveTasks(live.runtime))
      return {
        success: false,
        code: "busy",
        error: "cannot delete a conversation while it is running",
      };
  }
  const registered = await context.registry.get(cwd, sessionId);
  const path =
    registered?.state === "deleted"
      ? registered.target
      : await context.repository.findPath(cwd, sessionId);
  if (!path)
    return { success: false, code: "not_found", error: "session not found in this workspace" };
  try {
    // Commit deletion before cleanup so a restart cannot rediscover the transcript.
    await context.registry.markDeleted(cwd, sessionId, path);
    await context.server.cancelSessionJobs?.(cwd, sessionId);
    context.notificationHandoffs.delete(key);
    if (live) {
      live.suppressRecovery = true;
      context.events.expectExit(live.runtime);
      await context.manager.stop(live.key);
      context.live.delete(key);
    }
    const remove = async (file: string) => {
      await unlink(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    };
    await remove(path);
    await remove(configPath(cwd, sessionId));
    return { success: true };
  } catch (error) {
    return { success: false, code: "delete_failed", error: String(error) };
  }
}

export async function shutdownAll(context: SessionLifecycleContext): Promise<void> {
  context.stopping = true;
  for (const timer of context.recoveryTimers.values()) clearTimeout(timer);
  context.recoveryTimers.clear();
  for (const item of context.live.values()) if (item.watchdog) clearTimeout(item.watchdog);
  await Promise.allSettled(context.recovering.values());
  for (const item of context.live.values()) context.events.expectExit(item.runtime);
  await context.manager.shutdownAll();
  context.live.clear();
  await context.events.flush();
}
