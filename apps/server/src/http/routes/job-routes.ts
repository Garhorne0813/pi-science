import { jobErrorHandler, sendJobError } from "../error-handler.js";
import { applicationErrorStatus } from "../application-error.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  jobListQuerySchema,
  jobParamsSchema,
  jobRequirementSchema,
  jobSubmitRequestSchema,
} from "@pi-science/contracts";
import {
  JobCoordinator,
  JobRequestError,
  publicJobRecord,
} from "../../runtime/jobs/job-coordinator.js";
import { z } from "zod";
import { parseInput } from "../request-input.js";
import { requireWorkspace } from "../workspace-context.js";

const workspaceQuerySchema = z.object({ cwd: z.string().optional() });

async function workspace(query: unknown): Promise<string> {
  const { cwd } = parseInput(workspaceQuerySchema, query, "cwd must be a string", ["cwd"]);
  return requireWorkspace(cwd || ".");
}

export function registerJobRoutes(app: FastifyInstance, jobs: JobCoordinator): void {
  app.setErrorHandler(jobErrorHandler);
  app.post(
    "/api/jobs/capabilities",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request) => {
      const requirement = parseInput(
        jobRequirementSchema,
        request.body ?? {},
        "Invalid job requirement",
      );
      const query = request.query as Record<string, unknown>;
      if (query.cwd !== undefined) {
        const cwd = await workspace(request.query);
        return jobs.capabilitiesForWorkspace(cwd, requirement);
      }
      return jobs.capabilities(requirement);
    },
  );
  app.post(
    "/api/jobs",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const input = parseInput(jobSubmitRequestSchema, request.body, "Invalid job request");
      const headerKey = request.headers["idempotency-key"];
      if (
        headerKey !== undefined &&
        (typeof headerKey !== "string" ||
          !headerKey.length ||
          headerKey.length > 200 ||
          (input.idempotency_key && input.idempotency_key !== headerKey))
      ) {
        return sendJobError(
          request,
          reply,
          400,
          "invalid_request",
          "Invalid or conflicting Idempotency-Key",
          ["idempotency_key"],
        );
      }
      const cwd = await workspace(request.query);
      try {
        const record = await jobs.submit(cwd, {
          ...input,
          ...(headerKey ? { idempotency_key: headerKey } : {}),
        });
        return reply
          .code(202)
          .header("location", `/api/jobs/${record.job_id}?cwd=${encodeURIComponent(cwd)}`)
          .send(publicJobRecord(record));
      } catch (error) {
        if (error instanceof JobRequestError)
          return sendJobError(
            request,
            reply,
            applicationErrorStatus(error),
            error.code,
            error.message,
          );
        throw error;
      }
    },
  );
  app.get("/api/jobs", async (request) => {
    const query = parseInput(
      jobListQuerySchema,
      request.query,
      "limit must be an integer from 1 to 1000",
      ["limit"],
    );
    const cwd = await workspace(request.query);
    return { jobs: (await jobs.list(cwd, query.limit)).map(publicJobRecord) };
  });
  const handle =
    (operation: "get" | "cancel" | "logs") =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const params = parseInput(jobParamsSchema, request.params, "Invalid job id", ["job_id"]);
      const cwd = await workspace(request.query);
      const record = await jobs[operation](cwd, params.job_id);
      if (!record) return sendJobError(request, reply, 404, "not_found", "Job not found");
      return operation === "logs"
        ? record
        : publicJobRecord(record as Awaited<ReturnType<JobCoordinator["submit"]>>);
    };
  app.get("/api/jobs/:job_id", handle("get"));
  app.post("/api/jobs/:job_id/cancel", handle("cancel"));
  app.get("/api/jobs/:job_id/logs", handle("logs"));
}
