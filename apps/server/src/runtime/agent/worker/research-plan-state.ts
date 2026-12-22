import { value } from "@earendil-works/pi-agent-core/node";

type PlanState =
  | { status: "required"; revision: 0 }
  | {
      status: "pending" | "changes_requested" | "cancelled";
      revision: number;
      invocationId: string;
      activePlanId?: string;
    }
  | { status: "approved"; revision: number; invocationId: string; planId: string };

export const researchPlanAddress = (operationId: string) =>
  value<PlanState>("pi-science", `research-plan/${operationId}`);

export const REQUEST_RESEARCH_PLAN = /^\/plan(?:\s|$)/;
