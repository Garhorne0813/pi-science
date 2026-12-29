import { BoundedSseStream } from "../sse-stream.js";
import type { FastifyInstance } from "fastify";
import {
  executionListResponseSchema,
  executionRecordSchema,
  executionLogResponseSchema,
} from "@pi-science/contracts";
import {
  executionRepository,
  type ExecutionRepository,
} from "../../runtime/executions/execution-repository.js";
import { subscribeExecutionEvents } from "../../runtime/executions/execution-events.js";
import type { JobCoordinator } from "../../runtime/jobs/job-coordinator.js";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";

async function workspace(
  request: { query: unknown },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
): Promise<string | null> {
  const query = request.query as Record<string, unknown>;
  try {
    return await validateWorkspaceCwd(typeof query.cwd === "string" && query.cwd ? query.cwd : ".");
  } catch (error) {
    reply.code(403).send({ error: String(error) });
    return null;
  }
}

import type { BackgroundNotebookRuns } from "../../runtime/agent/background-notebook.js";

export function registerExecutionRoutes(
  app: FastifyInstance,
  jobs?: Pick<JobCoordinator, "logs"> & Partial<Pick<JobCoordinator, "get">>,
  executions: ExecutionRepository = executionRepository,
  backgroundNotebooks?: BackgroundNotebookRuns,
): void {
  app.get("/api/executions/events", async (request, reply) => {
    const cwd = await workspace(request, reply);
    if (!cwd) return;
    // Refresh notifications: reconnecting clients fetch a fresh REST snapshot.
    const stream = new BoundedSseStream();
    reply.header("cache-control", "no-cache");
    reply.header("x-accel-buffering", "no");
    const push = (text: string) => stream.enqueue(text);
    push(": connected\n\n");
    const unsubscribe = subscribeExecutionEvents(cwd, (event) =>
      push(`data: ${JSON.stringify(event)}\n\n`),
    );
    const heartbeat = setInterval(() => push(": ping\n\n"), 15_000);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      stream.destroy();
    };
    request.raw.once("close", cleanup);
    stream.once("close", cleanup);
    return reply.type("text/event-stream").send(stream);
  });

  app.get("/api/executions", async (request, reply) => {
    const cwd = await workspace(request, reply);
    if (!cwd) return;
    const query = request.query as {
      limit?: string;
      offset?: string;
      session_id?: string;
      search?: string;
      only_errors?: string;
      background?: string;
    };
    if (typeof query.session_id !== "string" || !query.session_id.trim())
      return reply.code(400).send({ error: "Missing execution session_id" });
    if (query.only_errors !== undefined && !["true", "false"].includes(query.only_errors))
      return reply.code(400).send({ error: "Invalid execution only_errors filter" });
    if (query.background !== undefined && !["true", "false"].includes(query.background))
      return reply.code(400).send({ error: "Invalid execution background filter" });
    const limit = Number(query.limit ?? 100);
    const offset = Number(query.offset ?? 0);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 1_000 ||
      !Number.isInteger(offset) ||
      offset < 0
    ) {
      return reply.code(400).send({ error: "Invalid execution pagination" });
    }
    const options = {
      limit,
      offset,
      session_id: query.session_id,
      search: typeof query.search === "string" ? query.search : undefined,
      only_errors: query.only_errors === "true",
      background: query.background === "true",
    };
    // Lists read the execution projection. SQLite updates Job and Execution together.
    return executionListResponseSchema.parse(await executions.query(cwd, options));
  });

  app.get<{ Params: { execution_id: string } }>(
    "/api/executions/:execution_id",
    async (request, reply) => {
      const cwd = await workspace(request, reply);
      if (!cwd) return;
      let execution = await executions.get(cwd, request.params.execution_id);
      if (execution?.kind === "job" && execution.correlation.job_id && jobs?.get) {
        await jobs.get(cwd, execution.correlation.job_id);
        execution = await executions.get(cwd, request.params.execution_id);
      }
      return execution
        ? executionRecordSchema.parse(execution)
        : reply.code(404).send({ error: "Execution not found" });
    },
  );

  app.post<{ Params: { execution_id: string } }>(
    "/api/executions/:execution_id/detach",
    async (request, reply) => {
      const cwd = await workspace(request, reply);
      if (!cwd) return;
      const record = await executions.releaseForegroundWait(cwd, request.params.execution_id);
      return record ?? reply.code(404).send({ error: "Managed execution not found" });
    },
  );

  if (backgroundNotebooks)
    app.post<{ Params: { execution_id: string } }>(
      "/api/executions/:execution_id/cancel",
      async (request, reply) => {
        const cwd = await workspace(request, reply);
        if (!cwd) return;
        const record = await backgroundNotebooks.cancel(cwd, request.params.execution_id);
        return record ?? reply.code(404).send({ error: "Background Notebook execution not found" });
      },
    );

  app.get<{ Params: { execution_id: string } }>(
    "/api/executions/:execution_id/logs",
    async (request, reply) => {
      const cwd = await workspace(request, reply);
      if (!cwd) return;
      const execution = await executions.get(cwd, request.params.execution_id);
      if (!execution) return reply.code(404).send({ error: "Execution not found" });
      const jobId = execution.kind === "job" ? execution.correlation.job_id : undefined;
      if (jobs && jobId) {
        const logs = await jobs.logs(cwd, jobId);
        if (logs)
          return executionLogResponseSchema.parse({
            execution_id: execution.execution_id,
            stdout: logs.stdout,
            stderr: logs.stderr,
            source: "job" as const,
            complete: !logs.stdout_truncated && !logs.stderr_truncated,
          });
      }
      return executionLogResponseSchema.parse({
        execution_id: execution.execution_id,
        stdout: [
          ...new Set(
            [execution.result.stdout_preview, execution.result.output_preview].filter(Boolean),
          ),
        ].join("\n"),
        stderr: [
          ...new Set([execution.result.stderr_preview, execution.result.error].filter(Boolean)),
        ].join("\n"),
        source: "preview" as const,
        complete: false,
      });
    },
  );
}
