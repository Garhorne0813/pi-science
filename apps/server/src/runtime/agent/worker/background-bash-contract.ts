import { executionArtifactNamePattern } from "../../artifacts/workspace-artifact-publisher.js";
import { z } from "zod";

const executionId = z.string().regex(/^exec_[a-f0-9]{24}$/);
export const notebookRunParamsSchema = z
  .object({
    path: z.string().min(1).max(4096),
    cell_ids: z.array(z.string().min(1).max(256)).min(1).max(50),
    result_artifact: z.string().regex(new RegExp(executionArtifactNamePattern)).optional(),
    clean_kernel: z.boolean().optional(),
    continue_on_error: z.boolean().optional(),
    timeout_seconds: z.number().int().min(1).max(600).optional(),
  })
  .strict();
export const backgroundExecutionOperationSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("bash_submit"),
      command: z.string().min(1).max(100_000),
      description: z.string().max(80),
      timeout: z.number().positive().max(600),
      waitSeconds: z.number().min(0).max(600).optional(),
      operationId: z.string().min(1).max(256),
      invocationId: z.string().min(1).max(256),
      toolCallId: z.string().min(1).max(256).optional(),
      turnId: z.string().min(1).max(256),
      policyId: z.string().regex(/^[a-f0-9]{64}$/),
      skillDirectories: z.array(z.string().max(4096)).max(512),
    })
    .strict(),
  z
    .object({
      action: z.literal("notebook_submit"),
      params: notebookRunParamsSchema,
      waitSeconds: z.number().min(0).max(600).optional(),
      grant: z.string().min(1).max(4096),
      description: z.string().max(80),
      operationId: z.string().min(1).max(256),
      invocationId: z.string().min(1).max(256),
      toolCallId: z.string().min(1).max(256).optional(),
      turnId: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      action: z.literal("execution_list"),
      cursor: z
        .string()
        .regex(/^[a-f0-9-]{36}\.\d{1,15}$/)
        .optional(),
    })
    .strict(),
  z.object({ action: z.literal("execution_notifications") }).strict(),
  z.object({ action: z.literal("execution_acknowledge"), executionId }).strict(),
  z.object({ action: z.literal("execution_detach"), executionId }).strict(),
  z.object({ action: z.literal("execution_wait"), executionId }).strict(),
  z.object({ action: z.literal("execution_status"), executionId }).strict(),
  z
    .object({
      action: z.literal("execution_observations"),
      executionId,
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z.object({ action: z.literal("execution_cancel"), executionId }).strict(),
]);
export type BackgroundExecutionOperation = z.infer<typeof backgroundExecutionOperationSchema>;
export const backgroundExecutionProgressSchema = z.object({
  current: z.number(),
  total: z.number(),
});
export const artifactPublishErrorLimit = 512;
export const backgroundArtifactPublishErrorsSchema = z
  .array(z.object({ path: z.string().max(128), error: z.string().max(artifactPublishErrorLimit) }))
  .max(1);
export const backgroundExecutionResultSchema = z.object({
  execution_id: executionId,
  status: z.enum([
    "pending",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "timed_out",
    "interrupted",
    "lost",
  ]),
  description: z.string().optional(),
  unavailable: z.boolean().optional(),
  source_operation_id: z.string().optional(),
  tool: z.enum(["bash", "notebook_run"]).optional(),
  foreground_wait_until: z.number().optional(),
  progress: backgroundExecutionProgressSchema.optional(),
  artifact_count: z.number().int().nonnegative().optional(),
  cell_execution_ids: z.array(z.string()).optional(),
  exit_code: z.number().nullable().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  output: z.string().optional(),
  workspace_changes_observed: z.array(z.string()).max(16).optional(),
  workspace_changes_total: z.number().int().nonnegative().optional(),
  workspace_changes_path_truncated: z.boolean().optional(),
  workspace_changes_truncated: z.boolean().optional(),
  workspace_changes_next_offset: z.number().int().nonnegative().optional(),
  artifact_publish_errors: backgroundArtifactPublishErrorsSchema.optional(),
  artifact_refs: z
    .array(
      z.object({
        artifact_id: z.string(),
        version: z.number(),
        relation: z.literal("output"),
      }),
    )
    .optional(),
});
export type BackgroundExecutionResult = z.infer<typeof backgroundExecutionResultSchema>;
export const backgroundExecutionPageSchema = z.object({
  executions: z.array(backgroundExecutionResultSchema),
  total: z.number().int().nonnegative(),
  next_cursor: z.string().nullable(),
});
export const backgroundExecutionResponseSchema = z.union([
  backgroundExecutionResultSchema,
  z.array(backgroundExecutionResultSchema),
  backgroundExecutionPageSchema,
]);
export type BackgroundExecutionResponse = z.infer<typeof backgroundExecutionResponseSchema>;
export type RequestBackgroundExecution = (
  operation: BackgroundExecutionOperation,
  signal?: AbortSignal,
) => Promise<BackgroundExecutionResponse>;
