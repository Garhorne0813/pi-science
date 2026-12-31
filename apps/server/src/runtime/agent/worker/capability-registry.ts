import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  BACKGROUND_CONTEXT,
  createEditTool,
  createReadTool,
  createWriteTool,
  laneConfig,
  type JsonlSessionMetadata,
  type Session,
} from "@earendil-works/pi-agent-core/node";
import type { Context } from "@earendil-works/pi-agent-core/harness/context";
import { basename, dirname, join } from "node:path";
import type { ExecutionRepository } from "../../executions/execution-repository.js";
import {
  networkApprovalEndpoint,
  startNetworkApprovalChannel,
} from "../../sandbox/network-approval-channel.js";
import { requestNetworkApproval } from "../../sandbox/network-approval-client.js";
import { isWithin, operatorExecutionMode } from "../../sandbox/policy.js";
import { sandboxPlatformSupported } from "../../sandbox/platform.js";
import { readHostGrants } from "../../sandbox/host-grants.js";
import { workspaceSkillResources } from "../../sandbox/workspace-read-authorization.js";
import { workspaceInstructions } from "../prompts/workspace-instructions.js";
import { webTools } from "../../../web/tools.js";
import { readSourceEvidenceTool, citeEvidenceTool } from "./citation-evidence-tool.js";
import { citationVerifyTool } from "./citation-tool.js";
import { confinedReadTool, type SandboxIdentity } from "./confined-read-tool.js";
import { discoveryToolsVersion, migrateDiscoveryTools } from "./discovery-tool-migration.js";
import type { RequestEnvironment } from "./environment-bridge.js";
import { executionBudgetTools } from "./execution-budget.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import { McpCapability, isMcpTool } from "./mcp-capability.js";
import { McpExecutionClock } from "./mcp-execution-clock.js";
import { AgentMemoryClient } from "./memory-tools.js";
import { requestNetworkAccess } from "./network-approval.js";
import type { BackgroundExecutions } from "./background-executions.js";
import {
  backgroundExecutionResultSchema,
  type RequestBackgroundExecution,
} from "./background-bash-contract.js";
import { executionControlTool } from "./background-bash-tool.js";
import { hostAccessTools } from "./host-access-tools.js";
import { networkAccessTool } from "./network-access-tool.js";
import { researchPlanTool } from "./research-plan-tool.js";
import { notebookHarnessTools } from "./notebook-tools.js";
import type { AgentRuntimeStartOptions } from "./protocol.js";
import { questionnaireHarnessTool } from "./questionnaire-tool.js";
import { sandboxBashTool } from "./sandbox-bash.js";
import { SubagentBridge, subagentControlTool, subagentHarnessTool } from "./subagent-tool.js";
import type { RuntimeEvent } from "../agent-runtime-types.js";
import { todoHarnessTool, todoStateAddress } from "./todo-tool.js";
import { workerToolAccess, type WorkerTool } from "./tool-access.js";
import { workbenchTools } from "./workbench-tools.js";
import { discoveryBackendAvailable } from "./workspace-discovery-contract.js";
import { workspaceDiscoveryTools } from "./workspace-discovery-tools.js";
import { workspaceFileTool } from "./workspace-file-tool.js";

interface CapabilityContext {
  options: AgentRuntimeStartOptions;
  session: Session<JsonlSessionMetadata>;
  interactive: boolean;
  newSession: boolean;
  hasLaneConfiguration: boolean;
  skillPaths: string[];
  getSkillFiles: () => Promise<string[]>;
  interactions: InteractionBridge;
  emit: (event: RuntimeEvent) => void;
  environment: Record<string, string>;
  executions: () => Promise<ExecutionRepository>;
  requestEnvironment?: RequestEnvironment;
  backgroundBash?: RequestBackgroundExecution;
  backgroundExecutions?: BackgroundExecutions;
}

interface Registration {
  tools: WorkerTool[];
  budgeted?: boolean;
  // Restore tools introduced after a lane was created. Preserve the order
  // used by existing sessions when several default groups are newly available.
  restoreOrder?: number;
}

export type CapabilityRegistry = Awaited<ReturnType<typeof createCapabilityRegistry>>;

export async function createCapabilityRegistry({
  options,
  session,
  interactive,
  newSession,
  hasLaneConfiguration,
  skillPaths,
  getSkillFiles,
  interactions,
  emit,
  environment,
  executions,
  requestEnvironment,
  backgroundBash,
  backgroundExecutions,
}: CapabilityContext) {
  const { cwd, allowedTools, delegatedAgent, parentSessionId } = options;
  const sessionId = session.metadata.id;
  const subagents = new SubagentBridge(emit);
  const candidateScoped =
    !!options.executionGrantId ||
    !!options.sandboxCandidateId ||
    options.executionScope === "candidate" ||
    options.executionScope === "confined";
  const identity: SandboxIdentity = {
    cwd,
    sessionId,
    budgetOperationId: options.budgetOperationId,
    candidateId: options.sandboxCandidateId,
    budgetNodeId: options.budgetNodeId,
    executionGrantId: options.executionGrantId,
    delegatedAgent,
    executionScope: options.executionScope ?? (candidateScoped ? "confined" : "workspace"),
  };
  const unrestricted = !candidateScoped && !delegatedAgent;
  const discoveryAvailable = discoveryBackendAvailable();
  const discoveryEligible = discoveryAvailable && unrestricted && allowedTools === undefined;
  // Migrate before Harness caches its lane configuration.
  if (newSession && discoveryEligible)
    await session.setValue(discoveryToolsVersion, 1, BACKGROUND_CONTEXT);
  else await migrateDiscoveryTools(session, discoveryEligible);

  const budgets = executionBudgetTools(cwd, options.budgetOperationId, options.budgetNodeId);
  const localExecutionTool = (tool: WorkerTool): WorkerTool => {
    const bounded = budgets.wrap(tool);
    if (!backgroundExecutions) return bounded;
    if (!backgroundBash) return backgroundExecutions.wrap(bounded);
    return {
      ...bounded,
      async execute(...args) {
        const result = await bounded.execute(...args);
        if ((result.details as { background?: boolean } | undefined)?.background === true) {
          const execution = backgroundExecutionResultSchema.parse(result.details);
          if (execution.status === "pending" || execution.status === "running")
            await backgroundExecutions.trackManaged(tool.name, execution, args[4].operationId);
          else await backgroundExecutions.managedResultCollected(execution, args[4].operationId);
        }
        return result;
      },
    };
  };
  const sandboxHostAccess = operatorExecutionMode() === "required" && sandboxPlatformSupported();
  const access = workerToolAccess(identity, candidateScoped, allowedTools, subagents, budgets);
  const mcpClock = new McpExecutionClock();
  const mcp =
    !candidateScoped && (allowedTools === undefined || allowedTools.some(isMcpTool))
      ? new McpCapability(
          options,
          session,
          interactions,
          mcpClock,
          delegatedAgent ? access.authorize : undefined,
          access.register,
          sandboxHostAccess
            ? async () => {
                const { workspaceKey, revision } = await readHostGrants(cwd);
                return JSON.stringify([workspaceKey, revision]);
              }
            : undefined,
        )
      : undefined;
  await mcp?.seedDiscovery(hasLaneConfiguration);

  const backendUrl = options.env?.PI_SCIENCE_BACKEND_URL ?? process.env.PI_SCIENCE_BACKEND_URL;
  const internalToken =
    options.env?.PI_SCIENCE_INTERNAL_TOKEN ?? process.env.PI_SCIENCE_INTERNAL_TOKEN;
  const memory =
    interactive && unrestricted && backendUrl && internalToken
      ? new AgentMemoryClient(cwd, sessionId, backendUrl, internalToken, session)
      : undefined;
  const currentSkillFiles = async () => {
    const files = await getSkillFiles();
    const local = workspaceSkillResources(cwd, files).files;
    return files.filter((file) => !isWithin(join(cwd, ".pi"), file) || local.includes(file));
  };
  // Skill policy is evaluated on each invocation. A standalone .md skill
  // does not grant Bash access to its containing directory.
  const currentSkillDirectories = async () =>
    (await currentSkillFiles())
      .filter((file) => basename(file) === "SKILL.md" && !skillPaths.includes(dirname(file)))
      .map(dirname);
  const networkApproval =
    !candidateScoped &&
    (!delegatedAgent || parentSessionId) &&
    (allowedTools === undefined ||
      allowedTools.some((name) => name === "bash" || name === "notebook_run" || isMcpTool(name)))
      ? await startNetworkApprovalChannel(
          cwd,
          sessionId,
          async ({ domain, profile, contextId }, signal) => {
            const finish =
              contextId && profile === "mcp" ? mcpClock.beginApproval(contextId) : undefined;
            signal = contextId ? mcpClock.approvalSignal(contextId, signal) : signal;
            try {
              if (delegatedAgent) {
                const parent = await networkApprovalEndpoint(cwd, parentSessionId!);
                return parent
                  ? await requestNetworkApproval(parent, domain, profile, signal, contextId)
                  : false;
              }
              const result = await requestNetworkAccess(interactions, { domain, profile }, signal);
              return ["granted", "already_allowed"].includes(result.details.status);
            } finally {
              finish?.();
            }
          },
        )
      : undefined;
  try {
    const workspaceSessionId = unrestricted ? sessionId : undefined;
    const registrations: Registration[] = [
      {
        tools:
          !candidateScoped && discoveryAvailable
            ? workspaceDiscoveryTools({ cwd, skillFiles: currentSkillFiles })
            : [],
      },
      { tools: memory?.tools() ?? [], restoreOrder: 4 },
      {
        tools:
          interactive && unrestricted && !parentSessionId && backendUrl && internalToken
            ? workbenchTools(cwd, sessionId, backendUrl, internalToken)
            : [],
        restoreOrder: 5,
      },
      {
        tools: [
          confinedReadTool(
            workspaceFileTool(
              createReadTool(),
              cwd,
              skillPaths,
              workspaceSessionId,
              currentSkillFiles,
            ),
            identity,
          ),
        ],
      },
      {
        tools: [
          localExecutionTool(
            sandboxBashTool(
              identity,
              environment,
              currentSkillDirectories,
              executions,
              requestEnvironment
                ? {
                    request: requestEnvironment,
                    confirm: interactions.confirmPermission.bind(interactions),
                  }
                : undefined,
              interactions,
              backgroundBash,
              backgroundExecutions?.ready,
            ),
          ),
        ],
      },
      {
        tools: backgroundBash
          ? [
              executionControlTool(
                backgroundBash,
                backgroundExecutions?.managedResultCollected.bind(backgroundExecutions),
              ),
            ]
          : [],
        restoreOrder: 3,
      },
      {
        tools: [
          workspaceFileTool(createEditTool(), cwd, skillPaths, workspaceSessionId, undefined, {
            sessionId,
            getExecutions: executions,
          }),
          workspaceFileTool(createWriteTool(), cwd, skillPaths, workspaceSessionId, undefined, {
            sessionId,
            getExecutions: executions,
          }),
          todoHarnessTool(session),
        ],
      },
      {
        tools: interactive && unrestricted ? [researchPlanTool(session, interactions)] : [],
        restoreOrder: 6,
      },
      { tools: [subagentControlTool(subagents)] },
      { tools: [subagentHarnessTool(subagents)], budgeted: true },
      { tools: backgroundExecutions ? [backgroundExecutions.controlTool()] : [] },
      {
        tools: notebookHarnessTools(
          cwd,
          sessionId,
          identity,
          interactions,
          backgroundBash,
          backgroundExecutions?.ready,
        ).map((tool) =>
          tool.name === "notebook_run" ? localExecutionTool(tool) : budgets.wrap(tool),
        ),
      },
      { tools: [questionnaireHarnessTool(interactions)] },
      {
        tools:
          interactive && sandboxHostAccess && unrestricted && !parentSessionId
            ? [...hostAccessTools(cwd, interactions), networkAccessTool(interactions)]
            : [],
        restoreOrder: 2,
      },
      {
        tools: unrestricted
          ? [
              citationVerifyTool(cwd),
              readSourceEvidenceTool(cwd, sessionId),
              citeEvidenceTool(cwd, sessionId),
            ]
          : [],
      },
      {
        tools:
          !candidateScoped && (access.allows("web_search") || access.allows("web_fetch"))
            ? await webTools()
            : [],
        restoreOrder: 1,
      },
    ].map(({ tools, budgeted, ...registration }: Registration) => ({
      ...registration,
      tools: access.register(tools, budgeted),
    }));
    const tools = registrations.flatMap((registration) => registration.tools);
    const restoreNames = registrations
      .filter((registration) => registration.restoreOrder !== undefined)
      .sort((a, b) => a.restoreOrder! - b.restoreOrder!)
      .flatMap((registration) => registration.tools.map(({ name }) => name));

    return {
      tools,
      budgets,
      subagents,
      networkApproval,
      prepare: (binding: Parameters<McpCapability["prepare"]>[0]) => mcp?.prepare(binding),
      preparationAborted: () => mcp?.preparationAborted ?? false,
      cancelPreparation: (error: Error) => mcp?.cancelPreparation(error),
      drainPreparation: () => mcp?.drainPreparation(),
      retireConnector: (connectorId: string) => mcp?.retire(connectorId),
      close: () => mcp?.close(),
      status: () => mcp?.status() ?? { mcpDiagnostics: [], approvalBoundProcesses: 0 },
      executionScope: identity.executionScope ?? "workspace",
      memoryInstructions: (proactivePrompt?: string) => memory?.instructions(proactivePrompt),
      async openResearchPlanTasks(planId: string, context: Context) {
        const state = (await session.getValue(todoStateAddress("main"), context))?.value?.state;
        return state?.tasks.filter(
          (task) => task.planId === planId && ["pending", "in_progress"].includes(task.status),
        );
      },
      async transformContext(messages: AgentMessage[], context: Context) {
        let references = memory ? await memory.references(messages) : messages;
        const configuration = (await session.getValue(laneConfig("main"), context))?.value;
        // Context loading is a read capability, including inside delegated runs.
        if (
          !candidateScoped &&
          configuration?.activeToolNames.includes("read") &&
          access.allows("read")
        ) {
          const permission = delegatedAgent
            ? await access.delegatedPermission("read", context.abortSignal)
            : { success: true };
          if (permission.success) references = [await workspaceInstructions(cwd), ...references];
        }
        return references;
      },
      activeTools(previous: string[], available: Set<string>) {
        const selected = previous.filter(
          (name) => available.has(name) || mcp?.keepsSelection(name),
        );
        for (const name of restoreNames)
          if (available.has(name) && !selected.includes(name)) selected.push(name);
        if (
          selected.includes("subagent") &&
          available.has("subagent_control") &&
          !selected.includes("subagent_control")
        )
          selected.push("subagent_control");
        if (
          available.has("execution_task") &&
          selected.some((name) => name === "bash" || name === "notebook_run") &&
          !selected.includes("execution_task")
        )
          selected.push("execution_task");
        return selected;
      },
    };
  } catch (error) {
    await networkApproval?.close().catch(() => undefined);
    throw error;
  }
}
