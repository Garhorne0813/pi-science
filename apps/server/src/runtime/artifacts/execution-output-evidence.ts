import { workspaceFile, withFileWriteLock } from "../../storage/persistence.js";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import {
  WORKSPACE_FILE_MUTATION_PRODUCER,
  type ExecutionRepository,
  type FinishExecutionInput,
} from "../executions/execution-repository.js";
import type { ExecutionCorrelation } from "@pi-science/contracts";
import { beginWorkspaceExecution } from "./workspace-execution-capture.js";

export const withExecutionEvidenceLock = <T>(cwd: string, operation: () => Promise<T>) =>
  withFileWriteLock(workspaceFile(cwd, "execution-output-evidence"), operation);

let writerOwner: { pid: number; identity: ReturnType<typeof ownerProcessIdentity> } | undefined;
function executionWriterOwner() {
  return (writerOwner ??= {
    pid: process.pid,
    identity: ownerProcessIdentity(process.pid, process.platform),
  });
}

export async function recordWorkspaceMutation<T>(
  executions: ExecutionRepository,
  cwd: string,
  tool: string,
  correlation: ExecutionCorrelation,
  execute: () => Promise<T>,
): Promise<T> {
  const activity = await beginWorkspaceExecution(cwd);
  try {
    const producer = WORKSPACE_FILE_MUTATION_PRODUCER;
    const record = await withExecutionEvidenceLock(cwd, () =>
      executions.start(cwd, {
        kind: "tool",
        surface: "local",
        producer,
        correlation,
        request: { tool },
        runtime: { file_owner: executionWriterOwner() },
      }),
    );
    let status: "failed" | "succeeded" = "failed";
    try {
      const result = await execute();
      status = "succeeded";
      return result;
    } finally {
      await settleWorkspaceMutation(executions, cwd, record.execution_id, {
        producer,
        status,
        ended_at: new Date().toISOString(),
      });
    }
  } finally {
    await activity.close();
  }
}

async function settleWorkspaceMutation(
  executions: ExecutionRepository,
  cwd: string,
  id: string,
  result: FinishExecutionInput,
  retryMs = 0,
): Promise<void> {
  try {
    await executions.finish(cwd, id, result);
  } catch (error) {
    if (retryMs === 0) {
      console.warn("Could not settle workspace file mutation evidence; retrying", id, error);
      return settleWorkspaceMutation(executions, cwd, id, result, 250);
    }
    // Keep the original end time when reconciling. The writer is gone even
    // when SQLite cannot store that fact yet.
    setTimeout(() => {
      void settleWorkspaceMutation(executions, cwd, id, result, Math.min(retryMs * 2, 30_000));
    }, retryMs).unref();
  }
}
