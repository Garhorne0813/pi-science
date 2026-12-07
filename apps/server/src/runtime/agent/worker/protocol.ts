import { egressAuditRecordSchema } from "../../../security/egress-audit-transport.js";
import {
  coreStorageRequestSchema,
  coreStorageResponseSchema,
  type CoreStorageRequest,
  type CoreStorageResponse,
} from "./core-storage-bridge.js";
import {
  executionRequestSchema,
  executionResponseSchema,
  type ExecutionRequest,
  type ExecutionResponse,
} from "./execution-contract.js";
import { productInputSchema } from "../../events/product-input.js";
import type { PromptConfiguration } from "../prompts/compose.js";
import { z } from "zod";
import { initialSessionApprovalSchema, type CreateSessionRequest } from "@pi-science/contracts";
import {
  resultSchema,
  skillPolicySchema,
  type RuntimeCommand,
  type RuntimeNotification,
} from "./command-contract.js";
import type {
  ExecutionScope,
  RuntimeEvent,
  RuntimeResult,
  RuntimeSkillPolicy,
} from "../agent-runtime-types.js";
import type { RuntimeSettings } from "../agent-runtime-settings.js";

export interface AgentRuntimeStartOptions {
  cwd: string;
  initialApproval?: CreateSessionRequest["initialApproval"];
  sessionId?: string;
  parentSessionId?: string;
  depth?: number;
  /** Exact tool capabilities. Without an mcp__ capability, MCP discovery is skipped. */
  allowedTools?: string[];
  /** Hidden children spend against the owning operation, never a fresh quota. */
  budgetOperationId?: string;
  /** Durable local node within the inherited task-tree ledger. */
  budgetNodeId?: string;
  delegatedAgent?: string;
  /** Assigned by authenticated parent dispatch; never inferred from child task text. */
  sandboxCandidateId?: string;
  /** Bound by dispatch from role metadata and inherited restrictions; never a tool parameter. */
  executionScope?: ExecutionScope;
  /** Opaque service-issued authority, never a model tool parameter. */
  executionGrantId?: string;
  sessionsRoot: string;
  coreSessionId?: string;
  model: { provider: string; modelId: string };
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  settings?: RuntimeSettings;
  applicationSettings?: { web_access?: unknown; allow_private_providers?: boolean };
  /** Interactive roles share application rules; isolated background tasks replace them. */
  prompt?: PromptConfiguration;
  skillPaths?: string[];
  skillPolicy?: RuntimeSkillPolicy;
  env?: Record<string, string>;
  credentialEnvNames?: string[];
  /** The session service binds events and applies its snapshot before activation. */
  deferActivation?: boolean;
  environmentOperations?: boolean;
}

const environmentBindingSchema = z
  .object({
    revisionId: z.string().min(1),
    environmentId: z.string().min(1),
    prefix: z.string().min(1),
  })
  .strict();
const environmentOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("binding") }).strict(),
  z
    .object({
      action: z.literal("install"),
      packages: z.array(z.string().min(1).max(256)).min(1).max(32),
      expectedRevisionId: z.string().min(1).max(128),
    })
    .strict(),
]);
const environmentResponseSchema = z
  .object({
    type: z.literal("environment_result"),
    id: z.string().uuid(),
    result: z.union([
      z.object({ binding: environmentBindingSchema.nullable() }).strict(),
      z.object({ error: z.string() }).strict(),
    ]),
  })
  .strict();
export type EnvironmentBinding = z.infer<typeof environmentBindingSchema>;
export type EnvironmentOperation = z.infer<typeof environmentOperationSchema>;
export type EnvironmentResponse = z.infer<typeof environmentResponseSchema>;

export type WorkerCommand =
  | CoreStorageResponse
  | EnvironmentResponse
  | ExecutionResponse
  | { type: "approval_granted"; id: string }
  | { type: "initialize"; requestId: string; options: AgentRuntimeStartOptions }
  | ({ type: "command"; requestId: string } & RuntimeCommand)
  | ({ type: "notification"; requestId: string } & RuntimeNotification)
  | { type: "shutdown" };

export type WorkerEvent =
  | { type: "egress_audit"; entry: z.infer<typeof egressAuditRecordSchema> }
  | CoreStorageRequest
  | ExecutionRequest
  | { type: "environment_request"; id: string; operation: EnvironmentOperation }
  | { type: "environment_cancel"; id: string }
  | { type: "approval_acquire"; id: string; key: string }
  | { type: "approval_release"; id: string }
  | { type: "ready"; sessionId: string }
  | { type: "result"; requestId: string; result: RuntimeResult }
  | { type: "runtime_event"; event: RuntimeEvent }
  | { type: "fatal"; error: string };

const startOptionsSchema = z
  .object({
    cwd: z.string().min(1),
    sessionsRoot: z.string().min(1),
    coreSessionId: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    parentSessionId: z.string().optional(),
    depth: z.number().int().nonnegative().optional(),
    allowedTools: z.array(z.string()).optional(),
    executionScope: z.enum(["workspace", "confined", "candidate"]).optional(),
    executionGrantId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    sandboxCandidateId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
      .optional(),
    budgetOperationId: z.string().min(1).optional(),
    budgetNodeId: z.string().min(1).optional(),
    delegatedAgent: z.string().min(1).optional(),
    model: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }).strict(),
    thinking: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    applicationSettings: z
      .object({
        web_access: z.unknown().optional(),
        allow_private_providers: z.boolean().optional(),
      })
      .strict()
      .optional(),
    settings: z
      .object({
        compaction_enabled: z.boolean().optional(),
        compaction_threshold_percent: z.number().min(50).max(95).optional(),
        model_context_window_override: z
          .object({ model: z.string(), context_window: z.number().int().positive() })
          .optional(),
      })
      .passthrough()
      .optional(),
    prompt: z
      .discriminatedUnion("mode", [
        z.object({ mode: z.literal("interactive"), role: z.string().optional() }).strict(),
        z.object({ mode: z.literal("isolated"), system: z.string() }).strict(),
      ])
      .optional(),
    skillPaths: z.array(z.string()).optional(),
    skillPolicy: skillPolicySchema.optional(),
    env: z.record(z.string(), z.string()).optional(),
    credentialEnvNames: z.array(z.string()).optional(),
    deferActivation: z.boolean().optional(),
    environmentOperations: z.boolean().optional(),
    initialApproval: initialSessionApprovalSchema.optional(),
  })
  .strict();
export const workerRequestSchema = z.discriminatedUnion("type", [
  coreStorageResponseSchema,
  environmentResponseSchema,
  executionResponseSchema,
  z.object({ type: z.literal("approval_granted"), id: z.string().uuid() }).strict(),
  z
    .object({
      type: z.literal("initialize"),
      requestId: z.string().min(1),
      options: startOptionsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("command"),
      requestId: z.string().min(1),
      command: z.string(),
      params: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      type: z.literal("notification"),
      requestId: z.string().min(1),
      notification: z.string(),
      params: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z.object({ type: z.literal("shutdown") }).strict(),
]);
export const workerEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("egress_audit"), entry: egressAuditRecordSchema }).strict(),
  coreStorageRequestSchema,
  executionRequestSchema,
  z
    .object({
      type: z.literal("environment_request"),
      id: z.string().uuid(),
      operation: environmentOperationSchema,
    })
    .strict(),
  z.object({ type: z.literal("environment_cancel"), id: z.string().uuid() }).strict(),

  z
    .object({
      type: z.literal("approval_acquire"),
      id: z.string().uuid(),
      key: z.string().min(1).max(4096),
    })
    .strict(),
  z.object({ type: z.literal("approval_release"), id: z.string().uuid() }).strict(),
  z.object({ type: z.literal("ready"), sessionId: z.string().min(1) }).strict(),
  z
    .object({ type: z.literal("result"), requestId: z.string().min(1), result: resultSchema })
    .strict(),
  z
    .object({
      type: z.literal("runtime_event"),
      event: productInputSchema.and(
        z.object({
          runtime_epoch: z.string().min(1),
          runtime_sequence: z.number().int().positive(),
        }),
      ),
    })
    .strict(),
  z.object({ type: z.literal("fatal"), error: z.string() }).strict(),
]);
