import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { assertExecutionGrantTool } from "../../sandbox/execution-grants.js";
import { childToolAllowance } from "../agent-definitions.js";
import type { SandboxIdentity } from "./confined-read-tool.js";
import type { executionBudgetTools } from "./execution-budget.js";
import type { SubagentBridge } from "./subagent-tool.js";

export type WorkerTool = AgentHarnessTool<{ env: NodeExecutionEnv }>;

export function workerToolAccess(
  identity: SandboxIdentity,
  candidateScoped: boolean,
  allowedTools: string[] | undefined,
  subagents: SubagentBridge,
  budgets: ReturnType<typeof executionBudgetTools>,
) {
  const allows = (name: string) => allowedTools?.includes(name) ?? true;
  async function delegatedPermission(tool: string, signal?: AbortSignal) {
    return subagents.request({ tool }, signal, "capability.requested");
  }
  async function authorize(tool: string, signal?: AbortSignal) {
    const permission = await delegatedPermission(tool, signal);
    if (!permission.success) throw new Error(permission.error ?? "Delegated capability denied");
  }

  function register(tools: WorkerTool[], budgeted = false): WorkerTool[] {
    return tools
      .filter(
        ({ name }) =>
          (allows(name) || ["execution_control", "execution_task"].includes(name)) &&
          (!candidateScoped || childToolAllowance([name], [name], "candidate").length > 0),
      )
      .map((tool) => {
        const execution = budgeted ? budgets.wrap(tool) : tool;
        if (!identity.delegatedAgent) return execution;
        return {
          ...execution,
          async execute(id, params, update, ctx, invocation, requestContext) {
            if (identity.executionGrantId) await assertExecutionGrantTool(identity, execution.name);
            await authorize(execution.name, requestContext.abortSignal);
            return execution.execute(id, params, update, ctx, invocation, requestContext);
          },
        };
      });
  }

  return { allows, authorize, delegatedPermission, register };
}
