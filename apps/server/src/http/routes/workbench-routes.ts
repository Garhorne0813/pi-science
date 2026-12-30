import type { FastifyInstance, FastifyReply } from "fastify";
import { saveSchema } from "@pi-science/contracts/workbench";
import { verifyWorkbench } from "../../runtime/agent/workbench-grant.js";
import type { WorkbenchService } from "../../workbench/workbench-service.js";
import { WorkbenchError } from "../../workbench/workbench-service.js";
import { requireQueryWorkspace } from "../workspace-context.js";
import { serveBytes } from "./byte-range.js";

function sendWorkbenchError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof WorkbenchError)) throw error;
  switch (error.code) {
    case "revision_conflict":
      return reply.code(409).send({ error: error.code, revision: error.details?.revision });
    case "range":
      return reply.code(416).send();
    case "snapshot_text":
      return reply.code(422).send({ error: error.message });
    case "snapshot_unauthorized":
      return reply.code(404).send({ error: error.message });
    case "conflict":
      return reply.code(409).send();
    case "invalid":
      return reply.code(400).send();
    case "forbidden":
      return reply.code(403).send();
    case "not_found":
      return reply.code(404).send();
    case "too_large":
      return reply.code(413).send();
    case "input_changed":
      return reply.code(409).send({ error: error.code });
    case "input_too_large":
    case "input_pending":
      return reply.code(422).send({ error: error.code, path: error.path });
    case "input_unavailable":
      return reply.code(422).send({ error: "Unavailable workbench input", ...error.details });
  }
}

export function registerWorkbenchRoutes(
  app: FastifyInstance,
  workbenches: WorkbenchService,
  agentSecret?: string,
) {
  const base = "/api/workbenches";
  const project = async (query: unknown) => workbenches.project(await requireQueryWorkspace(query));
  app.get(base, async (request) => {
    const { projectId } = await project(request.query);
    return workbenches.list(projectId);
  });
  app.get<{ Params: { id: string } }>(base + "/:id", async (request, reply) => {
    const { projectId } = await project(request.query);
    return workbenches
      .board(projectId, request.params.id)
      .catch((error) => sendWorkbenchError(reply, error));
  });
  app.get<{
    Params: { id: string; hash: string };
    Querystring: { path: string; revision?: string };
  }>(base + "/:id/content/:hash", async (request, reply) => {
    const target = await project(request.query);
    const { path, revision } = request.query;
    if (
      typeof path !== "string" ||
      (revision !== undefined &&
        (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision))))
    )
      return reply.code(400).send();
    const { id, hash } = request.params;
    try {
      const file = await workbenches.snapshot(
        target,
        id,
        path,
        hash,
        revision === undefined ? null : Number(revision),
      );
      return serveBytes(file.handle, reply, "application/octet-stream", hash);
    } catch (error) {
      return sendWorkbenchError(reply, error);
    }
  });
  app.delete<{ Params: { id: string }; Querystring: { revision: string } }>(
    base + "/:id",
    async (request, reply) => {
      const { projectId } = await project(request.query);
      try {
        await workbenches.delete(projectId, request.params.id, Number(request.query.revision));
        return reply.code(204).send();
      } catch (error) {
        return sendWorkbenchError(reply, error);
      }
    },
  );
  app.post(base, async (request, reply) => {
    const parsed = saveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid workbench" });
    return workbenches
      .saveBoard(await project(request.query), parsed.data)
      .catch((error) => sendWorkbenchError(reply, error));
  });
  app.post(base + "/agent", async (request, reply) => {
    const grant = verifyWorkbench(
      agentSecret ?? "",
      request.headers["x-workbench-grant"],
      request.body,
    );
    if (!grant) return reply.code(403).send();
    return workbenches
      .agentCommand(await project({ cwd: grant.cwd }), grant.sessionId, request.body)
      .catch((error) => sendWorkbenchError(reply, error));
  });
}
