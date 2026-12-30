import {
  executionArtifactNamePattern,
  publishExecutionOutput,
} from "../artifacts/workspace-artifact-publisher.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import { beginWorkspaceExecution } from "../artifacts/workspace-execution-capture.js";
import { diffWorkspaceSnapshots } from "../artifacts/workspace-artifact-snapshot.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";
import { snapshotSandboxOutputs } from "../sandbox/artifacts.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import { SANDBOX_RUNTIME } from "../sandbox/settings.js";
import type { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";

export const executeCellRequestSchema = z.object({
  language: z.enum(["python", "r"]),
  code: z.string(),
  notebook_id: z.string().optional().nullable(),
  session_id: z.string().min(1).optional().nullable(),
  operation_id: z.string().min(1).optional().nullable(),
  environment_revision_id: z.string().min(1).optional().nullable(),
  observe_workspace_changes: z.boolean().optional(),
  batch_id: z.uuid().optional(),
  kernel_instance_id: z.string().min(1).optional().nullable(),
  source: z.enum(["agent", "session_notebook", "file_notebook", "terminal", "chat"]).optional(),
  notebook_path: z.string().optional().nullable(),
  result_artifact: z.string().regex(new RegExp(executionArtifactNamePattern)).optional(),
  cell_id: z.string().optional().nullable(),
  timeout_seconds: z.number().min(1).max(600).optional(),
});

export const beginKernelBatchRequestSchema = executeCellRequestSchema
  .pick({ language: true, session_id: true, kernel_instance_id: true })
  .extend({ notebook_id: z.string().min(1), clean_kernel: z.boolean().optional() });

const gatewayOwner = {
  pid: process.pid,
  identity: ownerProcessIdentity(process.pid, process.platform),
};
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
  operationId?: string,
) {
  const correlatedOperation = operationId ?? body.operation_id;
  const code = body.code.slice(0, MAX_RECORDED_CODE_CHARS);
  const activity = await beginWorkspaceExecution(cwd);
  try {
    const before = await snapshotSandboxOutputs(cwd, policy);
    const execution = await executions.start(cwd, {
      kind: "kernel_cell",
      surface: body.language,
      producer: "node-kernel-gateway",
      correlation: {
        request_id: requestId,
        ...(body.session_id ? { session_id: body.session_id } : {}),
        ...(correlatedOperation ? { operation_id: correlatedOperation } : {}),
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
        ...(body.result_artifact ? { result_artifact: body.result_artifact } : {}),
        ...(body.cell_id ? { cell_id: body.cell_id } : {}),
      },
      runtime: {
        ...(policy.executionGrant ? { execution_grant_id: policy.executionGrant.id } : {}),
        sandbox_policy_id: policy.id,
        execution_mode: policy.mode,
        sandbox: policy.mode === "required" ? SANDBOX_RUNTIME : "trusted-host",
        cwd,
        gateway_timeout_ms: kernelTimeoutMs,
        gateway_owner: gatewayOwner,
        environment_id: environment.environment_id ?? "workspace-environment",
        environment_revision_id: environment.revision_id ?? "workspace-environment",
        environment_prefix: environment.prefix,
        ...(body.kernel_instance_id ? { kernel_instance_id: body.kernel_instance_id } : {}),
      },
    });
    return { before, execution, activity };
  } catch (error) {
    await activity.close();
    throw error;
  }
}

export async function captureKernelWorkspaceChanges(
  cwd: string,
  before: Awaited<ReturnType<typeof snapshotSandboxOutputs>>,
  policy: SandboxPolicy,
  activity: Awaited<ReturnType<typeof beginWorkspaceExecution>>,
  body: z.infer<typeof executeCellRequestSchema>,
  executionId: string,
  cellResult: string | null | undefined,
  overlappingExecution: boolean,
) {
  const after = await snapshotSandboxOutputs(cwd, policy);
  const diff = after ? diffWorkspaceSnapshots(before, after) : { created: [], modified: [] };
  const paths = [...diff.created, ...diff.modified].map(({ path }) => path);
  const evidence: Awaited<ReturnType<typeof activity.capture>> =
    body.observe_workspace_changes || overlappingExecution
      ? {
          files: { written: [] },
          artifacts: [],
          failures: [],
          ...(overlappingExecution ? { attributionSkipped: "concurrent_execution" } : {}),
        }
      : await activity.capture(policy, paths, {
          tool: "node-kernel-gateway",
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
        });
  if (body.result_artifact && cellResult !== undefined) {
    try {
      if (cellResult === null) throw new Error("The cell did not return a value");
      evidence.artifacts.push(
        await publishExecutionOutput(cwd, body.result_artifact, cellResult, {
          tool: "node-kernel-gateway",
          executionId,
          sessionId: body.session_id,
          source: "cell_result",
          notebookPath: body.notebook_path,
          cellId: body.cell_id,
        }),
      );
    } catch (error) {
      evidence.failures.push({ path: body.result_artifact, error: String(error) });
    }
  }
  const published = new Set(evidence.files.written.map(({ path }) => path));
  return {
    ...evidence,
    observedPaths: paths.filter((path) => !published.has(path)),
  };
}

export function preview(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).slice(0, MAX_RESULT_PREVIEW_CHARS);
}
