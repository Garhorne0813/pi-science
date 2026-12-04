import type { SessionCreationAttempt } from "../../modules/sessions/session-create-repository.js";
import { withApplicationState } from "../../storage/application-state-scope.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import type { SessionServerOptions } from "../agent/session/types.js";
import { defaultSessionApproval } from "../sandbox/approval-preferences.js";
import type { ApprovalMode } from "@pi-science/contracts";
import {
  withWorkspaceAdmission,
  WorkspaceLifecycleBusyError,
} from "../workspace/workspace-lifecycle.js";
import { ModelConfigService } from "../../model-config/model-config-service.js";
import type {
  CreateSessionRequest,
  PiConfig,
  SessionState,
  SessionStats,
} from "@pi-science/contracts";
import { resolve } from "node:path";
import { ConversationEventHub } from "../events/conversation-event-hub.js";
import { DurableEventStore } from "../events/event-store.js";
import { CitationAutoVerifyService } from "../citations/citation-auto-verify.js";
import { reportModelFailure } from "../agent/model-failure.js";

import type { RuntimeResult, RuntimeSkillPolicy } from "../agent/agent-runtime-types.js";
import { AgentCoreSessionService } from "../agent/agent-core-session-service.js";
import { agentModelCatalog, agentModels } from "../agent/worker/agent-models.js";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { loadDefaultPiConfig } from "../agent/runtime-config.js";
import { canonicalRuntimeModelRef } from "../agent/model-ref.js";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import { AgentSessionRepository } from "../agent/agent-session-repository.js";
import { loadSessionStats, saveSessionStats } from "./session-stats-repository.js";
import {
  foldEventRecordsTiming,
  maxTiming,
  mergeSessionStats,
  SessionStatsProjector,
  timingFromStats,
  type SessionTiming,
} from "./session-stats-projector.js";
import { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";
import { ensureProject } from "../../project/project-registry.js";

type RuntimeFailure = { error: string; code: string };
type StatsEventStore = {
  readAfter(
    cwd: string,
    sessionId: string,
    lastEventId?: string | null,
  ): Promise<Array<{ created_at: string; data: string }>>;
};
function runtimeKey(cwd: string, sessionId: string): string {
  return `${resolve(cwd)}\0${sessionId}`;
}
function effectiveConfig(requested?: Partial<PiConfig>): PiConfig {
  const defaults = loadDefaultPiConfig();
  const rawModel = requested?.model || defaults.model || null;
  const model = rawModel ? canonicalRuntimeModelRef(rawModel) : null;
  return {
    model,
    provider: requested?.provider || defaults.provider || null,
    api_key: requested?.api_key || null,
    // A thinking level has no stable meaning until a model is configured;
    // Pi may normalize it differently for its placeholder unknown model.
    thinking: model ? (requested?.thinking ?? defaults.thinking ?? "high") : null,
    compaction_enabled: requested?.compaction_enabled ?? defaults.compaction_enabled ?? true,
    compaction_threshold_percent:
      requested?.compaction_threshold_percent ?? defaults.compaction_threshold_percent,
    model_context_window: requested?.model_context_window ?? defaults.model_context_window,
    model_context_window_override:
      requested?.model_context_window_override ?? defaults.model_context_window_override,
    model_max_output_tokens: requested?.model_max_output_tokens ?? defaults.model_max_output_tokens,
    skills: requested?.skills?.length ? requested.skills : defaults.skills,
    extensions: requested?.extensions?.length ? requested.extensions : defaults.extensions,
  };
}

/** Product session facade for Agent Core. */
export class NodeSessionService {
  private readonly agentCore: AgentCoreSessionService;
  private readonly citationsAutoVerify: CitationAutoVerifyService;
  private memoryHooks?: {
    settled: (cwd: string, sessionId: string, turnId: string, status: string) => Promise<void>;
    deleted: (cwd: string, sessionId: string) => Promise<void>;
  };
  configureMemory(hooks: NonNullable<NodeSessionService["memoryHooks"]>) {
    this.memoryHooks = hooks;
  }

  private readonly statsProjector = new SessionStatsProjector();
  private log: (level: "info" | "warn" | "error", message: string) => void = () => {};
  constructor(
    private readonly eventHub: ConversationEventHub = new ConversationEventHub(),
    private readonly repository: AgentSessionRepository = new AgentSessionRepository(),
    private readonly environments: Pick<
      WorkspaceEnvironmentService,
      "environment"
    > = new WorkspaceEnvironmentService(),
    private readonly statsEventStore: StatsEventStore = new DurableEventStore(),
    agentCoreServer: SessionServerOptions = {},
    agentCore?: AgentCoreSessionService,
    private readonly applicationStore?: SqliteStateStore,
  ) {
    this.citationsAutoVerify = new CitationAutoVerifyService(repository);
    this.agentCore =
      agentCore ?? new AgentCoreSessionService(eventHub, environments, agentCoreServer);
    this.agentCore.configureProductLifecycle({
      observe: (cwd, sessionId, event) => {
        this.statsProjector.track(runtimeKey(cwd, sessionId), event, Date.now());
        reportModelFailure(this.log, event);
      },
      settled: (cwd, sessionId, turnId, status) => {
        this.citationsAutoVerify.schedule(cwd, sessionId, turnId, this.log);
        if (this.memoryHooks)
          void this.memoryHooks
            .settled(cwd, sessionId, turnId, status)
            .catch((error) => this.log("warn", String(error)));
      },
      stats: async (cwd, sessionId, counters) => {
        const checkpoint = await loadSessionStats(cwd, sessionId).catch(() => null);
        const timing = this.statsProjector.timingWithCheckpoint(
          runtimeKey(cwd, sessionId),
          timingFromStats(checkpoint),
        );
        const stats = mergeSessionStats(
          { ...counters },
          maxTiming(timing, await this.backfillTiming(cwd, sessionId)),
        );
        await saveSessionStats(cwd, sessionId, stats);
        return stats;
      },
    });
  }

  configureLogging(log: (level: "info" | "warn" | "error", message: string) => void): void {
    this.log = log;
  }
  configureBeforeRuntimeStart(hook: ((cwd: string) => Promise<void>) | null): void {
    this.agentCore.configureBeforeStart(hook);
  }

  async create(
    body: CreateSessionRequest,
    creation?: SessionCreationAttempt,
  ): Promise<{ id: string; cwd: string; project_id: string } | RuntimeFailure> {
    return this.admitted(
      body.cwd,
      () => this.createAdmitted(body, creation),
      (error) => ({ error: error.message, code: "busy" }),
    );
  }
  private async createAdmitted(
    body: CreateSessionRequest,
    creation?: SessionCreationAttempt,
  ): Promise<{ id: string; cwd: string; project_id: string } | RuntimeFailure> {
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(body.cwd);
    } catch (error) {
      return { error: String(error), code: "workspace_invalid" };
    }
    const migration = await this.ensureModelResources();
    if (migration) return migration;
    const project = await ensureProject(cwd);
    const config = creation?.resume?.initialization.config ?? effectiveConfig(body.config);
    const approval =
      creation?.resume?.initialization.approval ??
      body.initialApproval ??
      (await defaultSessionApproval());
    // Runtime authentication remains in the credential store. The initialization
    // intent only stores the product configuration needed to reopen the reservation.
    const { api_key: _credential, ...recoveryConfig } = config as PiConfig;
    const created = await this.agentCore.create(
      cwd,
      config,
      approval,
      creation
        ? {
            keyHash: creation.keyHash,
            initialization: { config: recoveryConfig, approval },
            resumeSessionId: creation.resume?.sessionId,
          }
        : undefined,
    );
    return "error" in created ? created : { id: created.id, cwd, project_id: project.id };
  }

  private async admitted<T>(
    cwd: string,
    operation: () => Promise<T>,
    reject: (error: WorkspaceLifecycleBusyError) => T,
  ): Promise<T> {
    try {
      return await withApplicationState(this.applicationStore, () =>
        withWorkspaceAdmission(cwd, operation),
      );
    } catch (error) {
      if (error instanceof WorkspaceLifecycleBusyError) return reject(error);
      throw error;
    }
  }

  private async prepare(
    cwdValue: string,
    sessionId: string,
    options: { metadataOnly?: boolean } = {},
  ): Promise<{ cwd: string } | RuntimeResult> {
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      return { success: false, error: String(error), code: "workspace_invalid" };
    }
    // Command metadata needs workspace/session validation,
    // but no model migration, credentials, or runtime activation.
    if (!options.metadataOnly) {
      const migration = await this.ensureModelResources();
      if (migration) return { success: false, ...migration };
    }
    await this.agentCore.waitForMutation(cwd, sessionId);
    if (await this.agentCore.owns(cwd, sessionId)) return { cwd };
    return { success: false, code: "not_found", error: "session not found in this workspace" };
  }

  async prepareHistory(cwdValue: string, sessionId: string): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.prepareHistoryAdmitted(cwdValue, sessionId),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async prepareHistoryAdmitted(
    cwdValue: string,
    sessionId: string,
  ): Promise<RuntimeResult> {
    const prepared = await this.prepare(cwdValue, sessionId, { metadataOnly: true });
    return "success" in prepared ? prepared : { success: true };
  }

  async command(
    sessionId: string,
    cwdValue: string,
    type: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.commandAdmitted(sessionId, cwdValue, type, params, signal),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async commandAdmitted(
    sessionId: string,
    cwdValue: string,
    type: string,
    params: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<RuntimeResult> {
    signal?.throwIfAborted();
    const prepared = await this.prepare(cwdValue, sessionId, {
      metadataOnly: type === "get_commands",
    });
    signal?.throwIfAborted();
    if ("success" in prepared) return prepared;
    const result = await this.agentCore.command(
      prepared.cwd,
      sessionId,
      type,
      params,
      effectiveConfig(),
      signal,
    );
    return result.success && (result.data as { cancelled?: boolean } | undefined)?.cancelled
      ? { ...result, success: false, code: "cancelled", error: "operation cancelled" }
      : result;
  }
  async notify(
    sessionId: string,
    cwdValue: string,
    type: string,
    params: Record<string, unknown>,
  ): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.notifyAdmitted(sessionId, cwdValue, type, params),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async notifyAdmitted(
    sessionId: string,
    cwdValue: string,
    type: string,
    params: Record<string, unknown>,
  ): Promise<RuntimeResult> {
    const prepared = await this.prepare(cwdValue, sessionId);
    return "success" in prepared
      ? prepared
      : this.agentCore.notify(prepared.cwd, sessionId, type, params);
  }
  async fork(sessionId: string, cwdValue: string, entryId?: string): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.forkAdmitted(sessionId, cwdValue, entryId),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async forkAdmitted(
    sessionId: string,
    cwdValue: string,
    entryId?: string,
  ): Promise<RuntimeResult> {
    const prepared = await this.prepare(cwdValue, sessionId);
    return "success" in prepared
      ? prepared
      : this.agentCore.fork(prepared.cwd, sessionId, entryId, effectiveConfig());
  }
  async configure(
    sessionId: string,
    cwdValue: string,
    model: string,
    thinking?: string,
  ): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.configureAdmitted(sessionId, cwdValue, model, thinking),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async configureAdmitted(
    sessionId: string,
    cwdValue: string,
    model: string,
    thinking?: string,
  ): Promise<RuntimeResult> {
    const prepared = await this.prepare(cwdValue, sessionId);
    return "success" in prepared
      ? prepared
      : this.agentCore.configure(prepared.cwd, sessionId, model, thinking, effectiveConfig());
  }
  async resume(sessionId: string, cwdValue: string): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.resumeAdmitted(sessionId, cwdValue),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async resumeAdmitted(sessionId: string, cwdValue: string): Promise<RuntimeResult> {
    const prepared = await this.prepare(cwdValue, sessionId);
    return "success" in prepared
      ? prepared
      : this.agentCore.resume(prepared.cwd, sessionId, effectiveConfig());
  }
  async state(
    sessionId: string,
    cwdValue: string,
    signal?: AbortSignal,
  ): Promise<SessionState | RuntimeFailure> {
    return this.admitted(
      cwdValue,
      () => this.stateAdmitted(sessionId, cwdValue, signal),
      (error) => ({ error: error.message, code: "busy" }),
    );
  }
  private async stateAdmitted(
    sessionId: string,
    cwdValue: string,
    signal?: AbortSignal,
  ): Promise<SessionState | RuntimeFailure> {
    signal?.throwIfAborted();
    const prepared = await this.prepare(cwdValue, sessionId);
    signal?.throwIfAborted();
    return "success" in prepared
      ? { error: prepared.error ?? "session unavailable", code: prepared.code ?? "runtime_error" }
      : this.agentCore.state(prepared.cwd, sessionId, effectiveConfig(), signal);
  }
  approvalTransitionPending(cwd: string, sessionId: string): boolean {
    return this.agentCore.approvalTransitionPending(cwd, sessionId);
  }

  async setApprovalMode(sessionId: string, cwdValue: string, mode: ApprovalMode, revision: number) {
    return this.admitted(
      cwdValue,
      async () => {
        const prepared = await this.prepare(cwdValue, sessionId);
        return "success" in prepared
          ? prepared
          : this.agentCore.setApprovalMode(prepared.cwd, sessionId, mode, revision);
      },
      (error) => ({ success: false, code: "busy", error: error.message }),
    );
  }
  async stats(
    sessionId: string,
    cwdValue: string,
  ): Promise<{ stats: SessionStats } | RuntimeFailure> {
    return this.admitted(
      cwdValue,
      () => this.statsAdmitted(sessionId, cwdValue),
      (error) => ({ error: error.message, code: "busy" }),
    );
  }
  private async statsAdmitted(
    sessionId: string,
    cwdValue: string,
  ): Promise<{ stats: SessionStats } | RuntimeFailure> {
    const prepared = await this.prepare(cwdValue, sessionId);
    return "success" in prepared
      ? { error: prepared.error ?? "session unavailable", code: prepared.code ?? "runtime_error" }
      : this.agentCore.stats(prepared.cwd, sessionId);
  }
  async exists(sessionId: string, cwdValue: string): Promise<boolean> {
    try {
      return (
        (await this.repository.findSession(await validateWorkspaceCwd(cwdValue), sessionId)) !==
        null
      );
    } catch {
      return false;
    }
  }
  async delete(sessionId: string, cwdValue: string): Promise<RuntimeResult> {
    return this.admitted(
      cwdValue,
      () => this.deleteAdmitted(sessionId, cwdValue),
      (error) => ({ success: false, error: error.message, code: "busy" }),
    );
  }
  private async deleteAdmitted(sessionId: string, cwdValue: string): Promise<RuntimeResult> {
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      return { success: false, error: String(error), code: "workspace_invalid" };
    }
    await this.agentCore.waitForMutation(cwd, sessionId);
    // Deletion can still finish cleanup for a tombstoned ID after a restart.
    const result = await this.agentCore.delete(cwd, sessionId);
    if (result.success || result.code === "not_found") {
      if (this.memoryHooks) await this.memoryHooks.deleted(cwd, sessionId);
      return { success: true };
    }
    return result;
  }

  closeIdleWorkspace(cwd: string): Promise<void> {
    return this.agentCore.closeIdleWorkspace(cwd);
  }
  hasActiveOperations(cwdValue: string): Promise<boolean> {
    return this.agentCore.hasActiveOperations(cwdValue);
  }
  async checkLiveDelivery(
    sessionId: string,
    cwd: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RuntimeResult> {
    return this.admitted(
      cwd,
      () => this.agentCore.checkLiveDelivery(cwd, sessionId, params, signal),
      () => ({ success: false, code: "busy" }),
    );
  }

  async liveSessions(cwdValue: string): Promise<Array<{ id: string; cwd: string }>> {
    const cwd = resolve(cwdValue);
    try {
      const live = this.agentCore.liveSessions(cwd);
      if (!live.length) return live;
      // Internal ownership starts when the Worker attaches. Public fallbacks
      // must wait for the durable creation receipt, including after a lost ACK.
      const pending = await this.repository.pendingCreationIds(cwd);
      return live.filter((session) => !pending.has(session.id));
    } catch {
      return [];
    }
  }
  sessionBusy(cwdValue: string, sessionId: string): boolean {
    try {
      return this.agentCore.sessionBusy(resolve(cwdValue), sessionId);
    } catch {
      return false;
    }
  }
  async liveSession(cwdValue: string): Promise<{ id: string; cwd: string } | null> {
    return (await this.liveSessions(cwdValue))[0] ?? null;
  }
  async activeSessionId(cwdValue: string): Promise<string | null> {
    return (await this.liveSession(cwdValue))?.id ?? null;
  }

  async availableModels(cwdValue: string): Promise<RuntimeResult> {
    try {
      await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      return { success: false, code: "workspace_invalid", error: String(error) };
    }
    return { success: true, data: { models: await agentModelCatalog() } };
  }
  async composerCommands(cwdValue: string): Promise<
    RuntimeResult<{
      commands: Array<{ name: string; description: string; source: string; group: string }>;
      revision: string;
    }>
  > {
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      return { success: false, code: "workspace_invalid", error: String(error) };
    }
    try {
      return { success: true, data: await this.agentCore.composerCommands(cwd, effectiveConfig()) };
    } catch (error) {
      return {
        success: false,
        code: "command_catalog_failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  async availableThinkingLevels(cwdValue: string, expectedModel?: string): Promise<RuntimeResult> {
    try {
      await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      return { success: false, code: "workspace_invalid", error: String(error) };
    }
    if (expectedModel) {
      const separator = expectedModel.indexOf("/");
      const model = agentModels().getModel(
        expectedModel.slice(0, separator),
        expectedModel.slice(separator + 1),
      );
      return model
        ? {
            success: true,
            data: { model: expectedModel, levels: getSupportedThinkingLevels(model) },
          }
        : { success: false, code: "invalid_model", error: "model is unavailable" };
    }
    const runtime = this.agentCore.liveRuntime(resolve(cwdValue));
    return runtime
      ? runtime.sendCommand("get_available_thinking_levels")
      : { success: false, code: "not_found", error: "no live agent runtime" };
  }
  async reloadConfiguration(): Promise<Array<{ cwd: string; oldId: string; newId: string }>> {
    await this.agentCore.reloadConfiguration();
    return [];
  }
  setGlobalSkillPolicy(policy: RuntimeSkillPolicy): Promise<void> {
    return this.agentCore.setGlobalSkillPolicy(policy);
  }
  refreshAllRuntimeSkills(): Promise<void> {
    return this.agentCore.refreshAllSkills();
  }
  async shutdownAll(): Promise<void> {
    await this.agentCore.shutdownAll();
    await this.eventHub.flush();
  }
  get activeCount(): number {
    return this.agentCore.processCount;
  }
  get processCount(): number {
    return this.agentCore.processCount;
  }
  private async ensureModelResources(): Promise<RuntimeFailure | null> {
    try {
      new ModelConfigService().readSync();
      return null;
    } catch {
      return {
        error: "Native model configuration is invalid; repair models.json",
        code: "invalid_model_config",
      };
    }
  }

  private async backfillTiming(cwd: string, sessionId: string): Promise<SessionTiming | null> {
    try {
      const records = await this.statsEventStore.readAfter(cwd, sessionId);
      if (!records || records.length === 0) return null;
      return foldEventRecordsTiming(records);
    } catch {
      return null;
    }
  }
}

export const nodeSessionService = new NodeSessionService();
