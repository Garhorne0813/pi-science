import { TurnArtifactRepository } from "../runtime/artifacts/turn-artifact-repository.js";
import { AgentCoreSessionService } from "../runtime/agent/agent-core-session-service.js";
import { withWorkspaceAdmission } from "../runtime/workspace/workspace-lifecycle.js";
import { AgentRuntimeManager } from "../runtime/agent/agent-runtime-manager.js";
import { PromptRequestRepository } from "../runtime/node/prompt-request-repository.js";
import { SteerRequestLedger } from "../runtime/node/steer-request-ledger.js";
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
import { MemoryBackground } from "../memory/background.js";
import { ConversationEventHub } from "../runtime/events/conversation-event-hub.js";
import { NodeSessionService } from "../runtime/node/node-session-service.js";
import type { RuntimeCatalogService } from "../runtime/agent/runtime-catalog.js";
import { AgentCoreCatalogService } from "../runtime/agent/agent-core-catalog.js";
import { AgentSessionRepository } from "../runtime/agent/agent-session-repository.js";
import { SettingsStore } from "../storage/settings-store.js";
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
  readonly turnArtifacts: TurnArtifactRepository;
  readonly sessionRegistry: AgentSessionRegistry;
  readonly steerRequests: SteerRequestLedger;
  readonly runtimeCatalog: Pick<RuntimeCatalogService, "getCatalog">;
  readonly settings: SettingsStore;
  readonly jobs: JobCoordinator;
  readonly environments: WorkspaceEnvironmentService;
  readonly kernels: NodeKernelManager;
  readonly notebooks: NotebookService;
  readonly memory: MemoryService;
  readonly memoryBackground: MemoryBackground;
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
    new SqliteStateStore({
      path: sqliteEnabled ? configPath("state.sqlite") : ":memory:",
      separateReader: sqliteEnabled,
    });
  const workspaces = new WorkspaceRepository(stateStore, sqliteEnabled);
  const environmentRepository = new EnvironmentRepository(stateStore);
  const jobRepository = new JobRepository(stateStore, workspaces);
  const eventStore = new DurableEventStore({}, stateStore);
  const turnArtifacts = new TurnArtifactRepository(stateStore);
  const events = new ConversationEventHub(eventStore);
  const executions = new ExecutionRepository(stateStore);
  const sessionRegistry = new AgentSessionRegistry(stateStore);
  const coreStore = sqliteEnabled ? stateStore : undefined;
  const sessionRepository = new AgentSessionRepository(sessionRegistry, coreStore);
  const runtimeCatalog = new AgentCoreCatalogService();
  const environments = new WorkspaceEnvironmentService(
    config?.micromambaExecutable,
    sqliteEnabled ? environmentRepository : undefined,
  );
  const kernels = new NodeKernelManager();
  const notebooks = new NotebookService({
    micromambaExecutable: config?.micromambaExecutable,
    micromambaResolver: () => environments.ensureMicromambaExecutable(),
    environments,
  });
  const settings = new SettingsStore(sqliteEnabled ? stateStore : undefined);
  const sessionServer: SessionServerOptions &
    Required<
      Pick<
        SessionServerOptions,
        "onWorkerExit" | "hasApprovalResources" | "revokeApprovalResources"
      >
    > = {
    backendUrl: config ? `http://127.0.0.1:${config.port}` : undefined,
    internalToken: config?.internalToken,
    onWorkerExit: (cwd: string, owner: string) => kernels.shutdownOwner(cwd, owner),
    hasApprovalResources: (cwd: string, owner: string) => kernels.hasOwner(cwd, owner),
    revokeApprovalResources: (cwd: string, owner: string) => kernels.revokeOwner(cwd, owner),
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
      executions,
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
      sessionRegistry,
      coreStore,
    ),
    repository: sessionRepository,
    turns: new DurableTurnLifecycle(events, stateStore),
    executions,
  });
  const sessions = new NodeSessionService(
    events,
    sessionRepository,
    environments,
    eventStore,
    sessionServer,
    agentCore,
    coreStore,
  );
  const mcpRepository = new McpRepository(stateStore);
  const mcp = new McpConnectorService(
    mcpRepository,
    workspaces,
    sessions,
    new McpRuntimeProjection(mcpRepository),
  );
  if (sqliteEnabled) sessions.configureBeforeRuntimeStart((cwd) => mcp.materializeWorkspace(cwd));
  const promptSubmissions = new PromptSubmissionService(
    sessions,
    sessionRepository,
    new PromptRequestRepository(sessionRepository, undefined, stateStore),
  );
  const steerRequests = new SteerRequestLedger(stateStore);
  const approvalInteractions = new ApprovalInteractionService(
    sessions,
    sqliteEnabled ? { mcp, events } : undefined,
    (message, code) => console.warn(message, code),
  );
  const jobs = new JobCoordinator(
    environments,
    {},
    executions,
    sqliteEnabled ? jobRepository : undefined,
  );
  const memoryBackground = new MemoryBackground(memory, sessions, jobs, sessionRepository);
  sessions.configureMemory({
    settled: (cwd, sessionId, turnId, status) =>
      memoryBackground.turnCompleted(cwd, sessionId, turnId, status),
    deleted: async (cwd, sessionId) => {
      const { context } = await memory.context(cwd);
      await memory.command(context, "frame.delete", { sessionId });
    },
  });
  return {
    promptSubmissions,
    approvalInteractions,
    executions,
    sessions,
    events,
    sessionRepository,
    turnArtifacts,
    sessionRegistry,
    steerRequests,
    runtimeCatalog,
    settings,
    jobs,
    memory,
    memoryBackground,
    environments,
    kernels,
    notebooks,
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
