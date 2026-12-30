import {
  createExecutionGrant,
  executionGrantPolicy,
  type ExecutionSelection,
} from "./execution-grants.js";
import { workspacePolicy } from "./policy.js";
import type { ExecutionScope } from "../agent/agent-runtime-types.js";
import type { AgentRuntimeStartOptions } from "../agent/worker/protocol.js";

export async function grantSubagentExecution({
  options,
  parentSessionId,
  scope,
  workerKey,
  budgetOwner,
  deadline,
  tools,
  selection,
}: {
  options: Pick<
    AgentRuntimeStartOptions,
    "cwd" | "executionGrantId" | "budgetOperationId" | "budgetNodeId"
  >;
  parentSessionId: string;
  scope: ExecutionScope;
  workerKey: string;
  budgetOwner: string;
  deadline: number;
  tools: string[];
  selection?: ExecutionSelection;
}): Promise<string | undefined> {
  if (scope === "workspace" || (!selection && !options.executionGrantId)) return;
  const parentPolicy = options.executionGrantId
    ? await executionGrantPolicy({
        cwd: options.cwd,
        sessionId: parentSessionId,
        budgetOperationId: options.budgetOperationId,
        budgetNodeId: options.budgetNodeId,
        executionGrantId: options.executionGrantId,
      })
    : await workspacePolicy(options.cwd, undefined, "analysis", parentSessionId);
  return createExecutionGrant({
    workspace: options.cwd,
    workerKey,
    budgetOwner,
    deadline,
    tools,
    selection: selection ?? {
      cwd: parentPolicy.cwd,
      read_paths: parentPolicy.readPaths.filter((path) => !parentPolicy.writePaths.includes(path)),
      write_paths: parentPolicy.writePaths,
    },
    parentPolicy,
    ...(options.executionGrantId ? { parentId: options.executionGrantId } : {}),
  });
}
