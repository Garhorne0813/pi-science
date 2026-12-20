import { createHash } from "node:crypto";
import { z } from "zod";
import {
  diffWorkspaceSnapshots,
  type WorkspaceDiff,
} from "../artifacts/workspace-artifact-snapshot.js";
import {
  publishWorkspaceArtifactsDetailed,
  type WorkspaceArtifactPublishFailure,
} from "../artifacts/workspace-artifact-publisher.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";
import { snapshotSandboxOutputs, sandboxArtifactCapture } from "../sandbox/artifacts.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import { SANDBOX_RUNTIME } from "../sandbox/settings.js";
import type { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";

export const executeCellRequestSchema = z.object({
  language: z.enum(["python", "r"]),
  code: z.string(),
  notebook_id: z.string().optional().nullable(),
  session_id: z.string().min(1).optional().nullable(),
  environment_revision_id: z.string().min(1).optional().nullable(),
  kernel_instance_id: z.string().min(1).optional().nullable(),
  observe_workspace_changes: z.boolean().optional(),
  source: z.enum(["agent", "session_notebook", "file_notebook", "terminal", "chat"]).optional(),
  notebook_path: z.string().optional().nullable(),
  cell_id: z.string().optional().nullable(),
  timeout_seconds: z.number().min(1).max(600).optional(),
});

const MAX_RECORDED_CODE_CHARS = 64 * 1024;
const MAX_RESULT_PREVIEW_CHARS = 16 * 1024;

export async function startKernelExecution(
  executions: ExecutionRepository,
  cwd: string,
  body: z.infer<typeof executeCellRequestSchema>,
  policy: SandboxPolicy,
  environment: Awaited<ReturnType<WorkspaceEnvironmentService["ensure"]>>,
  kernelTimeoutMs: number,
  requestId: string,
) {
  const code = body.code.slice(0, MAX_RECORDED_CODE_CHARS);
  const before = await snapshotSandboxOutputs(cwd, policy);
  const execution = await executions.start(cwd, {
    kind: "kernel_cell",
    surface: body.language,
    producer: "node-kernel-gateway",
    correlation: {
      request_id: requestId,
      ...(body.session_id ? { session_id: body.session_id } : {}),
    },
    request: {
      language: body.language,
      notebook_id: body.notebook_id ?? "default",
      code,
      code_sha256: createHash("sha256").update(body.code).digest("hex"),
      code_truncated: code.length !== body.code.length,
      timeout_seconds: body.timeout_seconds ?? 120,
      source: body.source ?? "agent",
      ...(body.notebook_path ? { notebook_path: body.notebook_path } : {}),
      ...(body.cell_id ? { cell_id: body.cell_id } : {}),
    },
    runtime: {
      ...(policy.executionGrant ? { execution_grant_id: policy.executionGrant.id } : {}),
      sandbox_policy_id: policy.id,
      execution_mode: policy.mode,
      sandbox: policy.mode === "required" ? SANDBOX_RUNTIME : "trusted-host",
      cwd,
      gateway_timeout_ms: kernelTimeoutMs,
      environment_id: environment.environment_id ?? "workspace-environment",
      environment_revision_id: environment.revision_id ?? "workspace-environment",
      environment_prefix: environment.prefix,
      ...(body.kernel_instance_id ? { kernel_instance_id: body.kernel_instance_id } : {}),
    },
  });
  return { before, execution };
}

export async function captureKernelOutputs(
  cwd: string,
  before: Awaited<ReturnType<typeof snapshotSandboxOutputs>>,
  executionId: string,
  body: z.infer<typeof executeCellRequestSchema>,
  logger: { warn: (...args: any[]) => void },
  policy: SandboxPolicy,
) {
  const after = await snapshotSandboxOutputs(cwd, policy);
  const diff = after ? diffWorkspaceSnapshots(before, after) : { created: [], modified: [] };
  // Workspace snapshots include changes from any concurrent writer.
  if (body.observe_workspace_changes) {
    return {
      written: [],
      artifacts: [],
      failures: [],
      observedPaths: [...diff.created, ...diff.modified].map(({ path }) => path),
    };
  }
  return {
    ...(await publishKernelOutputs(cwd, diff, executionId, body, logger, policy)),
    observedPaths: undefined,
  };
}

async function publishKernelOutputs(
  cwd: string,
  diff: WorkspaceDiff,
  executionId: string,
  body: z.infer<typeof executeCellRequestSchema>,
  logger?: { warn: (...args: any[]) => void },
  policy?: SandboxPolicy,
): Promise<{
  written: Array<{
    path: string;
    detection: "snapshot";
    sha256?: string;
    artifact_id?: string;
    artifact_version?: number;
  }>;
  artifacts: Array<{ artifact_id: string; version: number; relation: "output" }>;
  failures: WorkspaceArtifactPublishFailure[];
}> {
  const entries = [...diff.created, ...diff.modified];
  const published = await publishWorkspaceArtifactsDetailed(
    cwd,
    entries.map((entry) => entry.path),
    {
      tool: "node-kernel-gateway",
      ...(policy?.mode === "required" ? { captureFile: sandboxArtifactCapture(cwd, policy) } : {}),
      executionId,
      sessionId: body.session_id,
      source: body.source,
      notebookPath: body.notebook_path,
      cellId: body.cell_id,
      environment: {
        language: body.language,
        ...(body.environment_revision_id
          ? { environment_revision_id: body.environment_revision_id }
          : {}),
        ...(body.notebook_path ? { notebook_path: body.notebook_path } : {}),
        ...(body.cell_id ? { cell_id: body.cell_id } : {}),
      },
      onFailure: (failure) =>
        logger?.warn(
          {
            execution_id: executionId,
            artifact_path: failure.path,
            artifact_error: failure.error,
            ...(failure.code ? { error_code: failure.code } : {}),
          },
          "Kernel output artifact publication failed",
        ),
    },
  );

  const byPath = new Map(published.artifacts.map((artifact) => [artifact.path, artifact]));
  return {
    written: entries.map((entry) => {
      const artifact = byPath.get(entry.path);
      return {
        path: entry.path,
        detection: "snapshot" as const,
        ...(artifact
          ? {
              sha256: artifact.sha256,
              artifact_id: artifact.artifact_id,
              artifact_version: artifact.version,
            }
          : {}),
      };
    }),
    artifacts: published.artifacts.map((artifact) => ({
      artifact_id: artifact.artifact_id,
      version: artifact.version,
      relation: "output" as const,
    })),
    failures: published.failures,
  };
}

export function preview(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).slice(0, MAX_RESULT_PREVIEW_CHARS);
}
