import {
  createExecutionGrant,
  executionGrantPolicy,
  type ExecutionSelection,
} from "./execution-grants.js";
import { workspacePolicy } from "./policy.js";
import type { ExecutionScope } from "../agent/agent-runtime-types.js";
import type { AgentRuntimeStartOptions } from "../agent/worker/protocol.js";

export type ResolveLegacyCandidate = (
  binding: { cwd: string; sessionId: string; budgetOperationId: string },
  operationId: string,
  candidateId: string,
) => Promise<ExecutionSelection>;

export async function grantSubagentExecution({
  options,
  parentSessionId,
  scope,
  workerKey,
  budgetOwner,
  deadline,
  tools,
  selection,
  candidateId,
  operationId,
  resolveLegacyCandidate,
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
  candidateId?: string;
  operationId: string;
  resolveLegacyCandidate?: ResolveLegacyCandidate;
}): Promise<string | undefined> {
  if (scope === "workspace" || (!selection && !options.executionGrantId && !candidateId)) return;
  const parentPolicy = options.executionGrantId
    ? await executionGrantPolicy({
        cwd: options.cwd,
        sessionId: parentSessionId,
        budgetOperationId: options.budgetOperationId,
        budgetNodeId: options.budgetNodeId,
        executionGrantId: options.executionGrantId,
      })
    : await workspacePolicy(options.cwd, undefined, "analysis", parentSessionId);
  if (!selection && options.executionGrantId) {
    selection = {
      cwd: parentPolicy.cwd,
      read_paths: parentPolicy.readPaths.filter((path) => !parentPolicy.writePaths.includes(path)),
      write_paths: parentPolicy.writePaths,
    };
  }
  if (!selection) {
    if (!candidateId || !resolveLegacyCandidate)
      throw new Error("No authorized candidate sandbox selection");
    selection = await resolveLegacyCandidate(
      { cwd: options.cwd, sessionId: parentSessionId, budgetOperationId: budgetOwner },
      operationId,
      candidateId,
    );
  }
  return createExecutionGrant({
    workspace: options.cwd,
    workerKey,
    budgetOwner,
    deadline,
    tools,
    selection,
    parentPolicy,
    ...(options.executionGrantId ? { parentId: options.executionGrantId } : {}),
  });
}
