import {
  setValue,
  value,
  type AgentHarnessTool,
  type NodeExecutionEnv,
  type Session,
} from "@earendil-works/pi-agent-core/node";
import { Type, type Static } from "typebox";
import { boundedToolDetails } from "../../node/message-details.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import { loadTodoState, todoStateAddress } from "./todo-tool.js";
import type { Task } from "./todo-domain/tool/types.js";
import { researchPlanAddress } from "./research-plan-state.js";

const planSchema = Type.Object({
  goal: Type.String({ minLength: 1, maxLength: 240 }),
  steps: Type.Array(
    Type.Object({
      subject: Type.String({ minLength: 1, maxLength: 160 }),
      activeForm: Type.Optional(Type.String({ maxLength: 160 })),
      description: Type.Optional(Type.String({ maxLength: 240 })),
    }),
    { minItems: 1, maxItems: 8 },
  ),
  deliverables: Type.Array(Type.String({ minLength: 1, maxLength: 160 }), {
    minItems: 1,
    maxItems: 6,
  }),
});

type Proposal = Static<typeof planSchema>;

function result(text: string, details?: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

type PlanResult = ReturnType<typeof result>;

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function researchPlanTool(
  session: Session,
  interactions: InteractionBridge,
): AgentHarnessTool<{ env: NodeExecutionEnv }, typeof planSchema> {
  return {
    name: "propose_plan",
    label: "Research plan",
    replay: "safe",
    description:
      "In a /plan turn, submit the research goal, concrete steps and expected deliverables for the user to approve. This waits for their decision. Call again with a revised plan when they request changes. After approval use todo to update the returned step IDs.",
    parameters: planSchema,
    async execute(
      toolCallId,
      proposal,
      _update,
      _toolContext,
      { invocationId, operationId },
      context,
    ) {
      const address = researchPlanAddress(operationId);
      const receipt = value<PlanResult>("pi-science", `research-plan-result/${invocationId}`);
      const draft = value<{ revision: number; proposal: Proposal }>(
        "pi-science",
        `research-plan-version/${invocationId}`,
      );
      const admission = await session.mutate(async (mutator, ctx) => {
        const prior = (await mutator.getValue(receipt, ctx))?.value;
        if (prior) return { result: prior };
        const state = (await mutator.getValue(address, ctx))?.value;
        if (!state) return { result: result("Plan review is available in a /plan turn.") };
        if (state.status === "cancelled")
          return { result: result("The user cancelled plan review. Stop this task.") };
        if (state.status === "pending") {
          if (state.invocationId !== invocationId)
            return { result: result("Another plan version is awaiting the user's decision.") };
          const saved = (await mutator.getValue(draft, ctx))?.value;
          if (!saved) throw new Error("The pending plan version could not be recovered");
          return saved;
        }
        const revision = state.revision + 1;
        await mutator.commit(
          [
            setValue(address, { status: "pending", revision, invocationId }),
            setValue(draft, { revision, proposal }),
          ],
          ctx,
        );
        return { revision, proposal };
      }, context);
      if ("result" in admission) return admission.result!;

      const { revision } = admission;
      const submitted = admission.proposal;
      const answer = await interactions.request("Research plan", "", context.abortSignal, {
        method: "confirm",
        toolCallId,
        presentation: {
          titleKey: "researchPlan.title",
          titleParams: { revision },
          messageParams: {
            goal: submitted.goal,
            steps: submitted.steps
              .map(({ subject, description }) =>
                singleLine(description ? `${subject} — ${description}` : subject),
              )
              .join("\n"),
            deliverables: submitted.deliverables.map(singleLine).join("\n"),
          },
        },
      });
      context.abortSignal?.throwIfAborted();
      return session.mutate(async (mutator, ctx) => {
        const prior = (await mutator.getValue(receipt, ctx))?.value;
        if (prior) return prior;
        const current = (await mutator.getValue(address, ctx))?.value;
        if (current?.status !== "pending" || current.invocationId !== invocationId)
          return result("This decision no longer applies to the pending plan.");

        if (answer !== "true") {
          const feedback = answer?.startsWith("revise:") ? answer.slice(7, 2007).trim() : "";
          const status = feedback ? "changes_requested" : "cancelled";
          const response = result(
            feedback
              ? `The user requested changes. Submit a revised plan before executing. Feedback: ${feedback}`
              : "The user cancelled plan review. Stop this task.",
            { status, revision },
          );
          await mutator.commit(
            [setValue(address, { status, revision, invocationId }), setValue(receipt, response)],
            ctx,
          );
          return response;
        }

        const state = await loadTodoState("main", operationId, mutator, ctx);
        const planId = invocationId;
        const tasks: Task[] = submitted.steps.map((step, index) => ({
          ...step,
          id: state.nextId + index,
          status: "pending",
          planId,
        }));
        // Earlier plan snapshots remain in history; only retain ordinary tasks
        // and the newly approved plan in the mutable working snapshot.
        const next = {
          nextId: state.nextId + tasks.length,
          tasks: [...state.tasks.filter((task) => !task.planId), ...tasks],
        };
        const response = result(
          `Research plan v${revision} approved. Use todo.update on these step IDs:\n${tasks.map((task) => `#${task.id} ${task.subject}`).join("\n")}`,
          { action: "create", ...next, planId, revision },
        );
        if (boundedToolDetails(response.details) === undefined) {
          const failure = result(
            "The plan could not be added because the task snapshot is full. Plan execution remains paused.",
          );
          await mutator.commit(
            [
              setValue(address, { status: "changes_requested", revision, invocationId }),
              setValue(receipt, failure),
            ],
            ctx,
          );
          return failure;
        }
        await mutator.commit(
          [
            setValue(todoStateAddress("main"), { operationId, state: next }),
            setValue(address, { status: "approved", revision, invocationId, planId }),
            setValue(receipt, response),
          ],
          ctx,
        );
        return response;
      }, context);
    },
  };
}
