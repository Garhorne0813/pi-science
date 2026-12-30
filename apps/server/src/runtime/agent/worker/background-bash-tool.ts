import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import type {
  BackgroundExecutionResponse,
  BackgroundExecutionResult,
  RequestBackgroundExecution,
} from "./background-bash-contract.js";

export const waitSecondsParameter = Type.Number({
  minimum: 0,
  maximum: 600,
  description:
    "Omit to run synchronously. Set 0 to start in the background or a positive number to wait that long before returning an execution ID. A detached execution sends a completion notice to this conversation.",
});

export async function awaitBackgroundExecution(
  request: RequestBackgroundExecution,
  job: BackgroundExecutionResult,
  seconds: number,
  signal?: AbortSignal,
  returnWhenDetached = false,
): Promise<BackgroundExecutionResult> {
  const deadline = Date.now() + seconds * 1000;
  if (seconds === 0) return job;
  const wake = AbortSignal.timeout(Math.ceil(seconds * 1000));
  const waitSignal = signal ? AbortSignal.any([signal, wake]) : wake;
  try {
    while ((job.status === "pending" || job.status === "running") && Date.now() < deadline) {
      await delay(Math.min(500, Math.max(0, deadline - Date.now())), undefined, {
        signal: waitSignal,
      });
      const result = await request(
        { action: "execution_status", executionId: job.execution_id },
        waitSignal,
      );
      if (Array.isArray(result) || !("execution_id" in result))
        throw new Error("Invalid background execution status");
      job = result;
      if (returnWhenDetached && job.foreground_wait_until === 0) return job;
    }
  } catch (error) {
    if (signal?.aborted || !wake.aborted) throw error;
  }
  if (returnWhenDetached && (job.status === "pending" || job.status === "running")) {
    const detached = await request(
      { action: "execution_detach", executionId: job.execution_id },
      signal,
    );
    if (!("execution_id" in detached)) throw new Error("Invalid background execution status");
    return detached;
  }
  return job;
}

export function backgroundExecutionResult(result: BackgroundExecutionResponse, background = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    details:
      Array.isArray(result) || !("execution_id" in result)
        ? undefined
        : background
          ? { ...result, background }
          : result,
  };
}

export function executionControlTool(
  request: RequestBackgroundExecution,
  onCollected?: (result: BackgroundExecutionResult, operationId: string) => Promise<void>,
): AgentHarnessTool<{ env: NodeExecutionEnv }> {
  return {
    name: "execution_control",
    label: "Background executions",
    description:
      "List, inspect, collect, or cancel background Bash and Notebook executions in this conversation. Logs and workspace change previews are returned when available. Pass next_cursor as cursor to list, or workspace_changes_next_offset as offset to observations. Collect can wait without cancelling the execution.",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("status"),
          Type.Literal("collect"),
          Type.Literal("cancel"),
          Type.Literal("observations"),
        ]),
        execution_id: Type.Optional(Type.String({ pattern: "^exec_[a-f0-9]{24}$" })),
        cursor: Type.Optional(Type.String()),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
        wait_seconds: Type.Optional(Type.Number({ minimum: 0, maximum: 600 })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, _update, _ctx, invocation, context) {
      const { action, execution_id, wait_seconds, offset, cursor } = params as {
        action: "list" | "status" | "collect" | "cancel" | "observations";
        offset?: number;
        cursor?: string;
        execution_id?: string;
        wait_seconds?: number;
      };
      if (action === "list")
        return backgroundExecutionResult(
          await request({ action: "execution_list", cursor }, context.abortSignal),
        );
      if (!execution_id) throw new Error("execution_id is required");
      if (action === "observations")
        return backgroundExecutionResult(
          await request(
            { action: "execution_observations", executionId: execution_id, offset: offset ?? 0 },
            context.abortSignal,
          ),
        );
      const result = await request(
        {
          action: action === "cancel" ? "execution_cancel" : "execution_status",
          executionId: execution_id,
        },
        context.abortSignal,
      );
      if (action !== "collect" || Array.isArray(result) || !("execution_id" in result))
        return backgroundExecutionResult(result);
      const collected = await awaitBackgroundExecution(
        request,
        result,
        wait_seconds ?? 30,
        context.abortSignal,
      );
      if (collected.status !== "pending" && collected.status !== "running")
        await onCollected?.(collected, invocation.operationId);
      return backgroundExecutionResult(collected);
    },
  };
}
