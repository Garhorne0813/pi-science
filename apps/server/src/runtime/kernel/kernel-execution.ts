import { createHash } from "node:crypto";
import { z } from "zod";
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
  environment_revision_id: z.string().min(1).optional().nullable(),
  kernel_instance_id: z.string().min(1).optional().nullable(),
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

export async function observeKernelWorkspaceChanges(
  cwd: string,
  before: Awaited<ReturnType<typeof snapshotSandboxOutputs>>,
  policy: SandboxPolicy,
): Promise<string[]> {
  const after = await snapshotSandboxOutputs(cwd, policy);
  if (!after) return [];
  const diff = diffWorkspaceSnapshots(before, after);
  return [...diff.created, ...diff.modified].map(({ path }) => path);
}

export function preview(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).slice(0, MAX_RESULT_PREVIEW_CHARS);
}
