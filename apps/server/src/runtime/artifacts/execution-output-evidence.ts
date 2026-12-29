import type { ExecutionArtifactRef, ExecutionFileEvidence } from "@pi-science/contracts";
import { workspaceFile, withFileWriteLock } from "../../storage/persistence.js";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";
import { sandboxArtifactCapture, snapshotSandboxOutputs } from "../sandbox/artifacts.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import {
  publishWorkspaceArtifactsDetailed,
  type PublishWorkspaceArtifactOptions,
  type WorkspaceArtifactPublishFailure,
} from "./workspace-artifact-publisher.js";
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
