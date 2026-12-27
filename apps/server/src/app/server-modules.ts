import { AgentCoreSessionService } from "../runtime/agent/agent-core-session-service.js";
import { withWorkspaceAdmission } from "../runtime/workspace/workspace-lifecycle.js";
import {
  AgentRuntimeManager,
  hasAgentWorkerOwner,
  retireMcpConnectorRuntimes,
} from "../runtime/agent/agent-runtime-manager.js";
import { AgentSessionRegistry } from "../runtime/agent/agent-session-registry.js";
import { DurableTurnLifecycle } from "../runtime/artifacts/turn-lifecycle.js";
import { DurableEventStore } from "../runtime/events/event-store.js";
import {
  PromptSubmissionService,
  ApprovalInteractionService,
} from "../runtime/node/session-use-cases.js";
import { ExecutionRepository } from "../runtime/executions/execution-repository.js";
import type { SessionServerOptions } from "../runtime/agent/session/types.js";
import { MemoryService } from "../memory/service.js";
import {
  queueScienceReview,
  scienceReviewEnabled,
  type ScienceReviewDependencies,
} from "../project-review/science-review.js";
import { MemoryBackground } from "../memory/background.js";
import { ConversationEventHub } from "../runtime/events/conversation-event-hub.js";
import { NodeSessionService } from "../runtime/node/node-session-service.js";
import type { RuntimeCatalogService } from "../runtime/agent/runtime-catalog.js";
import { AgentCoreCatalogService } from "../runtime/agent/agent-core-catalog.js";
import { AgentSessionRepository } from "../runtime/agent/agent-session-repository.js";
import { SettingsStore } from "../storage/settings-store.js";
import { BackgroundNotebookRuns } from "../runtime/agent/background-notebook.js";
import { backgroundBashHandler } from "../runtime/agent/background-bash.js";
import { JobCoordinator } from "../runtime/jobs/job-coordinator.js";
import type { ServerConfig } from "../config/config.js";
import { WorkspaceEnvironmentService } from "../runtime/workspace/workspace-environment.js";
import { NodeKernelManager } from "../runtime/kernel/node-kernel-manager.js";
import { NotebookService } from "../runtime/notebooks/notebook-service.js";
import { configPath } from "../storage/persistence.js";
import { EnvironmentRepository } from "../storage/sqlite/repositories/environment-repository.js";
import { JobRepository } from "../storage/sqlite/repositories/job-repository.js";
import { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { SqliteStateStore } from "../storage/sqlite/state-store.js";
import { McpRepository } from "../storage/sqlite/repositories/mcp-repository.js";
import { McpConnectorService } from "../mcp/connector-service.js";
import { McpRuntimeProjection } from "../mcp/runtime-projection.js";

export interface ServerModules {
  readonly promptSubmissions: PromptSubmissionService;
  readonly approvalInteractions: ApprovalInteractionService;
  readonly executions: ExecutionRepository;
  readonly sessions: NodeSessionService;
  readonly events: ConversationEventHub;
  readonly sessionRepository: AgentSessionRepository;
  readonly runtimeCatalog: Pick<RuntimeCatalogService, "getCatalog">;
  readonly settings: SettingsStore;
  readonly jobs: JobCoordinator;
  readonly environments: WorkspaceEnvironmentService;
  readonly kernels: NodeKernelManager;
  readonly notebooks: NotebookService;
  readonly backgroundNotebooks?: BackgroundNotebookRuns;
  readonly memory: MemoryService;
  readonly memoryBackground: MemoryBackground;
  readonly scienceReview: ScienceReviewDependencies;
  readonly stateStore: SqliteStateStore;
  readonly workspaces: WorkspaceRepository;
  readonly environmentRepository: EnvironmentRepository;
  readonly jobRepository: JobRepository;
  readonly sqliteEnabled: boolean;
  configureBackendUrl?: (url: string) => void;
  readonly mcp: McpConnectorService;
}

export interface ServerModuleOptions {
  sqliteEnabled?: boolean;
  stateStore?: SqliteStateStore;
}

/** Creates an app-owned module graph. No mutable runtime state is shared across apps. */
export function createServerModules(
  config?: ServerConfig,
  options: ServerModuleOptions = {},
): ServerModules {
  const configuredSqlite = process.env.PI_SCIENCE_SQLITE_STATE;
  const sqliteEnabled =
    options.sqliteEnabled ?? (configuredSqlite === "1" || process.env.NODE_ENV !== "test");
  const stateStore =
    options.stateStore ??
    new SqliteStateStore({ path: sqliteEnabled ? configPath("state.sqlite") : ":memory:" });
  const workspaces = new WorkspaceRepository(stateStore);
  const environmentRepository = new EnvironmentRepository(stateStore);
  const jobRepository = new JobRepository(stateStore, workspaces);
  const eventStore = new DurableEventStore();
  const events = new ConversationEventHub(eventStore);
  const executions = new ExecutionRepository(stateStore);
  const sessionRepository = new AgentSessionRepository();
  const runtimeCatalog = new AgentCoreCatalogService();
  const environments = new WorkspaceEnvironmentService(
    config?.micromambaExecutable,
    sqliteEnabled ? environmentRepository : undefined,
  );
  const jobs = new JobCoordinator(
    environments,
    {},
    executions,
    sqliteEnabled ? jobRepository : undefined,
  );
  const kernels = new NodeKernelManager();
  const notebooks = new NotebookService({
    micromambaExecutable: config?.micromambaExecutable,
    micromambaResolver: () => environments.ensureMicromambaExecutable(),
    environments,
  });
  const settings = new SettingsStore();
  const backgroundNotebooks =
    config?.internalToken && config.nodeExecutions !== false
      ? new BackgroundNotebookRuns(
          executions,
          events,
          () => sessionServer.backendUrl!,
          config.internalToken,
          (cwd, owner) => kernels.shutdownOwner(cwd, owner),
          hasAgentWorkerOwner,
        )
      : undefined;
  const sessionServer: SessionServerOptions &
    Required<
      Pick<
        SessionServerOptions,
        "onWorkerExit" | "hasApprovalResources" | "revokeApprovalResources"
      >
    > = {
    backendUrl: config ? `http://127.0.0.1:${config.port}` : undefined,
    internalToken: config?.internalToken,
    onWorkerExit: async (cwd: string, owner: string) => {
      if (backgroundNotebooks) await backgroundNotebooks.retireIdleOwner(cwd, owner);
      else if (!hasAgentWorkerOwner(cwd, owner)) await kernels.shutdownOwner(cwd, owner);
    },
    cancelSessionJobs: async (cwd, owner) => {
      await Promise.all([
        jobs.cancelConversationBash(cwd, owner),
        backgroundNotebooks?.cancelOwner(cwd, owner),
      ]);
      await kernels.shutdownOwner(cwd, owner);
    },
    hasApprovalResources: (cwd: string, owner: string) =>
      kernels.hasOwner(cwd, owner) ||
      jobs.hasConversationBash(cwd, owner) ||
      !!backgroundNotebooks?.hasOwner(cwd, owner),
    revokeApprovalResources: async (cwd: string, owner: string) => {
      await Promise.all([
        jobs.cancelConversationBash(cwd, owner),
        backgroundNotebooks?.cancelOwner(cwd, owner),
      ]);
      return kernels.revokeOwner(cwd, owner);
    },
  };
  const memory = new MemoryService(
    stateStore,
    workspaces,
    sessionRepository,
    executions,
    sqliteEnabled || process.env.NODE_ENV === "test",
  );
  const agentCore = new AgentCoreSessionService(events, environments, sessionServer, {
    manager: new AgentRuntimeManager(
      sessionServer.onWorkerExit,
      stateStore.databasePath !== ":memory:" ? stateStore.databasePath : undefined,
      async (cwd, operation, signal) => {
        signal.throwIfAborted();
        const current =
          operation.action === "install"
            ? await withWorkspaceAdmission(cwd, () =>
                environments.installPackages(cwd, {
                  manager: "pip",
                  packages: operation.packages,
                  expectedRevisionId: operation.expectedRevisionId,
                  signal,
                }),
              )
            : await environments.status(cwd);
        if (current.error) throw new Error(current.error);
        return current.ready && current.revision_id && current.environment_id
          ? {
              revisionId: current.revision_id,
              environmentId: current.environment_id,
              prefix: current.prefix,
            }
          : null;
      },
      config?.nodeJobs === false && !backgroundNotebooks
        ? undefined
        : backgroundBashHandler(
            jobs,
            executions,
            events,
            backgroundNotebooks,
            config?.nodeJobs !== false,
          ),
    ),
    repository: sessionRepository,
    registry: new AgentSessionRegistry(),
    turns: new DurableTurnLifecycle(events, executions),
    executions,
  });
  const sessions = new NodeSessionService(
    events,
    sessionRepository,
    environments,
    eventStore,
    sessionServer,
    agentCore,
  );
  const mcpRepository = new McpRepository(stateStore);
  const mcp = new McpConnectorService(
    mcpRepository,
    workspaces,
    {
      retire: retireMcpConnectorRuntimes,
      async reloadEnvironment() {
        await sessions.reloadConfiguration();
      },
    },
    new McpRuntimeProjection(mcpRepository),
  );
  if (sqliteEnabled) sessions.configureBeforeRuntimeStart((cwd) => mcp.materializeWorkspace(cwd));
  const promptSubmissions = new PromptSubmissionService(sessions, sessionRepository);
  const approvalInteractions = new ApprovalInteractionService(
    sessions,
    sqliteEnabled ? { mcp, events } : undefined,
    (message, code) => console.warn(message, code),
  );
  const memoryBackground = new MemoryBackground(memory, sessions, jobs);
  const scienceReview: ScienceReviewDependencies = {
    sessions: sessionRepository,
    executions,
    async prepareSubmission(cwd, sessionId) {
      const bound = await memory.context(cwd, "user", sessionId);
      return {
        cwd: bound.cwd,
        skip: () =>
          memory.command(bound.context, "run.skip", {
            kind: "science_review",
            reason: "no_report",
          }),
        read: (messageId) => memory.command(bound.context, "run.scienceReview", { messageId }),
        enqueue: (report, evidence, executionIds) =>
          memoryBackground.enqueueScienceReview(bound.context, bound.cwd, report, evidence, executionIds),
      };
    },
  };
  sessions.configureScienceReview(async (cwd, sessionId, turnId, status) => {
    if (status === "completed" && scienceReviewEnabled())
      await queueScienceReview(scienceReview, cwd, sessionId, { turnId });
  });
  return {
    promptSubmissions,
    approvalInteractions,
    executions,
    sessions,
    events,
    sessionRepository,
    runtimeCatalog,
    settings,
    jobs,
    memory,
    memoryBackground,
    scienceReview,
    environments,
    kernels,
    notebooks,
    backgroundNotebooks,
    stateStore,
    workspaces,
    environmentRepository,
    jobRepository,
    sqliteEnabled,
    mcp,
    configureBackendUrl: (url: string) => {
      sessionServer.backendUrl = url;
    },
  };
}
