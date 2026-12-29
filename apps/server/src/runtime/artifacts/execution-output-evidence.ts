import type { ExecutionArtifactRef, ExecutionFileEvidence } from "@pi-science/contracts";
import { workspaceFile, withFileWriteLock } from "../../storage/persistence.js";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import {
  WORKSPACE_FILE_MUTATION_PRODUCER,
  type ExecutionRepository,
  type FinishExecutionInput,
} from "../executions/execution-repository.js";
import type { ExecutionCorrelation } from "@pi-science/contracts";
import { sandboxArtifactCapture, snapshotSandboxOutputs } from "../sandbox/artifacts.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import {
  publishWorkspaceArtifactsDetailed,
  type PublishWorkspaceArtifactOptions,
  type WorkspaceArtifactPublishFailure,
} from "./workspace-artifact-publisher.js";
import { beginWorkspaceExecution } from "./workspace-execution-capture.js";
import { diffWorkspaceSnapshots } from "./workspace-artifact-snapshot.js";

export const withExecutionEvidenceLock = <T>(cwd: string, operation: () => Promise<T>) =>
  withFileWriteLock(workspaceFile(cwd, "execution-output-evidence"), operation);

let writerOwner: { pid: number; identity: ReturnType<typeof ownerProcessIdentity> } | undefined;
export function executionWriterOwner() {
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

export async function snapshotExecutionBaseline(
  executions: ExecutionRepository,
  cwd: string,
  policy: SandboxPolicy,
  executionId: string,
) {
  return withExecutionEvidenceLock(cwd, async () => {
    const since = new Date().toISOString();
    const overlapping = await executions.hasOverlappingFileExecution(cwd, executionId, since);
    return {
      since,
      overlapping,
      files: overlapping ? null : await snapshotSandboxOutputs(cwd, policy),
    };
  });
}

type Evidence = {
  files: { written: ExecutionFileEvidence[] };
  artifacts: ExecutionArtifactRef[];
  failures: WorkspaceArtifactPublishFailure[];
  attributionSkipped?: "concurrent_execution";
};

export async function captureExecutionOutputs(
  executions: ExecutionRepository,
  cwd: string,
  policy: SandboxPolicy,
  baseline: Awaited<ReturnType<typeof snapshotExecutionBaseline>> | undefined,
  executionId: string,
  options: PublishWorkspaceArtifactOptions,
): Promise<Evidence> {
  const empty: Evidence = { files: { written: [] }, artifacts: [], failures: [] };
  if (baseline?.overlapping) return { ...empty, attributionSkipped: "concurrent_execution" };
  const before = baseline?.files;
  if (!before) return empty;
  return withExecutionEvidenceLock(cwd, async () => {
    const after = await snapshotSandboxOutputs(cwd, policy);
    if (!after) return empty;
    if (await executions.hasOverlappingFileExecution(cwd, executionId, baseline.since))
      return { ...empty, attributionSkipped: "concurrent_execution" };
    const diff = diffWorkspaceSnapshots(before, after);
    const entries = [...diff.created, ...diff.modified];
    const published = await publishWorkspaceArtifactsDetailed(
      cwd,
      entries.map((entry) => entry.path),
      {
        ...options,
        executionId,
        ...(policy.mode === "required" ? { captureFile: sandboxArtifactCapture(cwd, policy) } : {}),
      },
    );
    const byPath = new Map(published.artifacts.map((artifact) => [artifact.path, artifact]));
    return {
      files: {
        written: entries.map(({ path }) => {
          const artifact = byPath.get(path);
          return {
            path,
            detection: "snapshot" as const,
            ...(artifact && {
              sha256: artifact.sha256,
              artifact_id: artifact.artifact_id,
              artifact_version: artifact.version,
            }),
          };
        }),
      },
      artifacts: published.artifacts.map((artifact) => ({
        artifact_id: artifact.artifact_id,
        version: artifact.version,
        relation: "output",
      })),
      failures: published.failures,
    };
  });
}
