import { executionArtifactRefSchema, executionFileEvidenceSchema } from "@pi-science/contracts";
import { z } from "zod";

export const MAX_EXECUTION_REQUESTS = 8;
const MAX_EXECUTION_REQUEST_BYTES = 8 * 1024 * 1024;

const identityPart = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !value.includes("\0"), "Identity must not contain a NUL byte");
const invocation = {
  operationId: identityPart,
  invocationId: identityPart,
};
const data = z.record(z.string(), z.unknown());
const evidence = {
  files: z
    .object({
      read: z.array(executionFileEvidenceSchema).optional(),
      written: z.array(executionFileEvidenceSchema).optional(),
    })
    .strict()
    .optional(),
  artifacts: z.array(executionArtifactRefSchema).optional(),
};
const bashExecutionOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("exists"), ...invocation }).strict(),
  z
    .object({
      action: z.literal("start"),
      ...invocation,
      request: data,
      runtime: data,
    })
    .strict(),
  z
    .object({
      action: z.literal("finish"),
      ...invocation,
      status: z.enum(["succeeded", "failed", "cancelled", "timed_out"]),
      result: data,
      ...evidence,
    })
    .strict(),
]);

export const executionRequestSchema = z
  .object({
    type: z.literal("execution_request"),
    id: z.string().uuid(),
    operation: bashExecutionOperationSchema,
  })
  .strict();

export const executionResponseSchema = z
  .object({
    type: z.literal("execution_result"),
    id: z.string().uuid(),
    result: z.union([
      z.object({ value: z.boolean() }).strict(),
      z.object({ error: z.string() }).strict(),
    ]),
  })
  .strict();

export type ExecutionRequest = z.infer<typeof executionRequestSchema>;
export type ExecutionResponse = z.infer<typeof executionResponseSchema>;
export type BashExecutionOperation = z.infer<typeof bashExecutionOperationSchema>;
export type RequestBashExecution = (operation: BashExecutionOperation) => Promise<boolean>;

export function checkExecutionRequestSize(operation: BashExecutionOperation): void {
  if (Buffer.byteLength(JSON.stringify(operation)) > MAX_EXECUTION_REQUEST_BYTES)
    throw new Error("Execution storage request exceeds the size limit");
}
