import {
  branchTip,
  setValue,
  type AgentHarnessTool,
  type NodeExecutionEnv,
  type Session,
  type Value,
} from "@earendil-works/pi-agent-core/node";
import { boundedToolDetails } from "../../node/message-details.js";
import { EMPTY_STATE, type TaskState } from "./todo-domain/state/state.js";
import { applyTaskMutation } from "./todo-domain/state/state-reducer.js";
import { buildToolResult } from "./todo-domain/tool/response-envelope.js";
import { TASK_STATUSES, TodoParamsSchema, type TodoParams } from "./todo-domain/tool/types.js";
import { z } from "zod";
import { researchPlanAddress } from "./research-plan-state.js";

type Result = ReturnType<typeof buildToolResult>;
const address = <T>(key: string): Value<T> => ({ kind: "value", namespace: "pi-science", key });
type Mutation = Parameters<Parameters<Session["mutate"]>[0]>;
export const todoStateAddress = (branch: string) =>
  address<{ operationId: string; state: TaskState }>(`todo-state/${branch}`);
const stateSchema = z.object({
  nextId: z.number().int().positive(),
  tasks: z.array(
    z
      .object({
        id: z.number().int().positive(),
        subject: z.string(),
        status: z.enum(TASK_STATUSES),
        description: z.string().optional(),
        activeForm: z.string().optional(),
        blockedBy: z.array(z.number().int().positive()).optional(),
        note: z.string().optional(),
        planId: z.string().optional(),
        owner: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      })
      .passthrough(),
  ),
});

function snapshot(value: unknown): TaskState | undefined {
  const parsed = stateSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const state = parsed.data;
  const ids = new Set<number>();
  for (const task of state.tasks) {
    if (!Number.isSafeInteger(task.id) || task.id >= state.nextId || ids.has(task.id))
      return undefined;
    ids.add(task.id);
  }
  return { tasks: state.tasks, nextId: state.nextId };
}

export async function loadTodoState(
  branch: string,
  operationId: string,
  mutator: Mutation[0],
  context: Mutation[1],
): Promise<TaskState> {
  const saved = (await mutator.getValue(todoStateAddress(branch), context))?.value;
  if (saved?.operationId === operationId) return saved.state;
  const tip = (await mutator.getValue(branchTip(branch), context))?.value;
  if (tip) {
    const partials: TaskState[] = [];
    for (const entry of await mutator.scanBranch(
      { start: tip, order: "newestFirst", type: "message" },
      context,
    )) {
      if (
        entry.type !== "message" ||
        entry.message.role !== "toolResult" ||
        !["todo", "propose_plan"].includes(entry.message.toolName)
      )
        continue;
      const recovered = snapshot(entry.message.details);
      if (!recovered) continue;
      const details = entry.message.details as { partial?: unknown; status?: unknown } | undefined;
      if (details?.partial === true && details.status === "cancelled") {
        partials.unshift(recovered);
        continue;
      }
      // Partial cancellation projections carry only the active plan. Replay
      // their terminal outcomes over the last complete state, preserving all
      // other tasks and dependency edges.
      for (const partial of partials) {
        const updates = new Map(partial.tasks.map((task) => [task.id, task]));
        recovered.tasks = recovered.tasks.map((task) => {
          const update = updates.get(task.id);
          return update &&
            update.planId === task.planId &&
            update.status === "skipped" &&
            (task.status === "pending" || task.status === "in_progress")
            ? {
                ...task,
                status: "skipped" as const,
                note: [task.note, "Plan cancelled by user."].filter(Boolean).join("\n"),
              }
            : task;
        });
      }
      return recovered;
    }
  }
  return EMPTY_STATE;
}

/** Serialize concurrent calls and commit state with a replay receipt in one transaction. */
export function todoHarnessTool(
  session: Session,
  branch = "main",
): AgentHarnessTool<{ env: NodeExecutionEnv }> {
  return {
    name: "todo",
    label: "Todo",
    description:
      "Manage tasks for multi-step work. Keep one task in progress and mark it completed after verification. Every response includes the complete task snapshot.",
    parameters: TodoParamsSchema,
    async execute(_id, raw, _update, _toolContext, invocation, context) {
      const params = raw as TodoParams;
      return session.mutate(async (mutator, mutationContext) => {
        const receipt = address<Result>(
          `todo-result/${invocation.operationId}/${invocation.invocationId}`,
        );
        const previous = await mutator.getValue(receipt, mutationContext);
        if (previous) return previous.value;
        const stateAddress = todoStateAddress(branch);
        const state = await loadTodoState(branch, invocation.operationId, mutator, mutationContext);
        const plan = (
          await mutator.getValue(researchPlanAddress(invocation.operationId), mutationContext)
        )?.value;
        if (
          plan &&
          (plan.status !== "approved" || !isPlanProgressAction(params, state, plan.planId))
        ) {
          const rejected = buildToolResult(params.action, {}, state, {
            kind: "error",
            message:
              "Only step status and notes can change within an approved research plan. Use propose_plan to revise the plan.",
          });
          if (plan.status === "approved") rejected.details.planId = plan.planId;
          return rejected;
        }
        let applied = applyTaskMutation(state, params.action, params);
        let result = buildToolResult(params.action, params, applied.state, applied.op);
        if (plan?.status === "approved")
          result.details = { ...result.details, planId: plan.planId };
        if (boundedToolDetails(result.details) === undefined) {
          applied = {
            state,
            op: { kind: "error", message: "Task snapshot exceeds the history size limit" },
          };
          result = buildToolResult(params.action, {}, state, applied.op);
          if (plan?.status === "approved")
            result.details = { ...result.details, planId: plan.planId };
        }
        await mutator.commit(
          [
            setValue(stateAddress, { operationId: invocation.operationId, state: applied.state }),
            setValue(receipt, result),
          ],
          mutationContext,
        );
        return result;
      }, context);
    },
  };
}

function isPlanProgressAction(params: TodoParams, state: TaskState, planId: string): boolean {
  if (params.action === "list" || params.action === "get") return true;
  return (
    params.action === "update" &&
    params.status !== "deleted" &&
    state.tasks.some((task) => task.id === params.id && task.planId === planId) &&
    Object.keys(params).every((key) =>
      ["action", "id", "status", "note", "activeForm"].includes(key),
    )
  );
}
