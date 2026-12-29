import { createHash } from "node:crypto";
import { z } from "zod";
import {
  captureExecutionOutputs,
  type snapshotExecutionBaseline,
} from "../artifacts/execution-output-evidence.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import { SANDBOX_RUNTIME } from "../sandbox/settings.js";
import type { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";

export const executeCellRequestSchema = z.object({
  language: z.enum(["python", "r"]),
  code: z.string(),
  notebook_id: z.string().optional().nullable(),
  session_id: z.string().min(1).optional().nullable(),
  environment_revision_id: z.string().min(1).optional().nullable(),
  batch_id: z.uuid().optional(),
  kernel_instance_id: z.string().min(1).optional().nullable(),
  source: z.enum(["agent", "session_notebook", "file_notebook", "terminal", "chat"]).optional(),
  notebook_path: z.string().optional().nullable(),
  cell_id: z.string().optional().nullable(),
  timeout_seconds: z.number().min(1).max(600).optional(),
});

export const beginKernelBatchRequestSchema = executeCellRequestSchema
  .pick({ language: true, session_id: true })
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
  const code = body.code.slice(0, MAX_RECORDED_CODE_CHARS);
  const execution = await executions.start(cwd, {
    kind: "kernel_cell",
    surface: body.language,
    producer: "node-kernel-gateway",
    correlation: {
      request_id: requestId,
      ...(operationId === undefined ? {} : { operation_id: operationId }),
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
      gateway_owner: gatewayOwner,
      environment_id: environment.environment_id ?? "workspace-environment",
      environment_revision_id: environment.revision_id ?? "workspace-environment",
      environment_prefix: environment.prefix,
      ...(body.kernel_instance_id ? { kernel_instance_id: body.kernel_instance_id } : {}),
    },
  });
  return execution;
}

export function captureKernelOutputs(
  executions: ExecutionRepository,
  cwd: string,
  baseline: Awaited<ReturnType<typeof snapshotExecutionBaseline>>,
  executionId: string,
  body: z.infer<typeof executeCellRequestSchema>,
  logger: { warn: (...args: any[]) => void },
  policy: SandboxPolicy,
) {
  return captureExecutionOutputs(executions, cwd, policy, baseline, executionId, {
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
  });
}

export function preview(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).slice(0, MAX_RESULT_PREVIEW_CHARS);
}
