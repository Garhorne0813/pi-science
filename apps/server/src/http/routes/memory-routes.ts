import { ApplicationError } from "../../modules/application-error.js";
import { applicationErrorStatus } from "../application-error.js";
import { parseMemoryInput } from "../../modules/memory/commands.js";
import { AgentSessionRegistry } from "../../runtime/agent/agent-session-registry.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { MemoryService, verifyMemoryGrant, LOCAL_OWNER } from "../../memory/service.js";
import type { MemoryBackground } from "../../memory/background.js";
import type { NodeSessionService } from "../../runtime/node/node-session-service.js";
import { MemoryError, type MemoryContext } from "../../memory/schema.js";
import { pickContent } from "../../memory/repository.js";
export function registerMemoryRoutes(
  app: FastifyInstance,
  memory: MemoryService,
  background: MemoryBackground,
  sessions: NodeSessionService,
  secret?: string,
  registry = new AgentSessionRegistry(),
) {
  const getContext = async (req: FastifyRequest) => {
    const q = req.query as Record<string, string>;
    if (req.url.split("?")[0]?.startsWith("/api/memory/agent/")) {
      const grant = verifyMemoryGrant(req.headers["x-memory-grant"], secret);
      const registration = await registry.get(grant.cwd, grant.sessionId);
      if (
        registration?.parentSessionId ||
        (registration?.purpose && registration.purpose !== "conversation")
      )
        throw new MemoryError("forbidden", "Delegated Memory capability denied");
      if (!(await sessions.exists(grant.sessionId, grant.cwd)))
        throw new MemoryError("not_found", "Main session not found");
      return memory.context(grant.cwd, "agent", grant.sessionId);
    }
    if (req.url.split("?")[0] === "/api/memory/settings" && !q.cwd)
      return {
        cwd: "",
        context: {
          ownerId: LOCAL_OWNER,
          projectId: "",
          actor: "user" as const,
        },
      };
    return memory.context(q.cwd ?? ".", "user", q.sessionId);
  };
  const route = (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    handler: (
      request: FastifyRequest,
      ctx: Awaited<ReturnType<typeof getContext>>,
    ) => Promise<unknown>,
  ) =>
    app.route({
      method,
      url: "/api/memory" + path,
      handler: async (request, reply) => {
        try {
          return await handler(request, await getContext(request));
        } catch (e) {
          if (e instanceof ZodError)
            return reply.code(400).send({ error: e.issues.map((i) => i.message).join("; ") });
          if (e instanceof ApplicationError)
            return reply.code(applicationErrorStatus(e)).send({ error: e.message });
          throw e;
        }
      },
    });
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  const validateWriteContent = async (cwd: string, context: MemoryContext, input: unknown) => {
    const content = await memory.validateContent(cwd, context, input);
    const supplied = input as { pinned?: unknown } | undefined;
    // The content schema defaults pins at creation. An omitted pin must stay omitted on edits.
    return supplied?.pinned === undefined ? { ...content, pinned: undefined } : content;
  };
  route("GET", "/summary", async (_, ctx) => {
    const { total } = await memory.command(ctx.context, "browse", {
      pageSize: 1,
    });
    const reviews = await memory.command(ctx.context, "reviews");
    const { enabled, reauthorizationRequired } = await memory.command(ctx.context, "settings");
    return {
      count: total,
      projectId: ctx.context.projectId,
      pendingCount: reviews.records.length + reviews.proposals.length,
      enabled,
      ...(reauthorizationRequired ? { reauthorizationRequired } : {}),
    };
  });
  route("GET", "/records", async (req, ctx) =>
    memory.command(ctx.context, "browse", req.query as Record<string, unknown>),
  );
  route("GET", "/records/:id", async (req, ctx) =>
    memory.command(ctx.context, "read", { id: id(req) }),
  );
  route("POST", "/records", async (req, ctx) =>
    memory.command(ctx.context, "write", {
      ...body(req),
      operation: "append",
      content: await memory.validateContent(ctx.cwd, ctx.context, body(req).content),
    }),
  );
  route("PATCH", "/records/:id", async (req, ctx) => {
    const patch = body(req);
    if (patch.content === undefined)
      return memory.command(ctx.context, "pin", parseMemoryInput("pin", { ...patch, id: id(req) }));
    return memory.command(ctx.context, "write", {
      ...patch,
      id: id(req),
      operation: "replace",
      content: await validateWriteContent(ctx.cwd, ctx.context, patch.content),
    });
  });
  route("POST", "/records/:id/archive", async (req, ctx) =>
    memory.command(ctx.context, "write", { ...body(req), id: id(req), operation: "archive" }),
  );
  route("POST", "/records/:id/restore", async (req, ctx) =>
    memory.command(
      ctx.context,
      "restore",
      parseMemoryInput("restore", { ...body(req), id: id(req) }),
    ),
  );
  route("POST", "/records/archive", async (req, ctx) =>
    memory.command(ctx.context, "archive.batch", parseMemoryInput("archive.batch", body(req))),
  );
  route("DELETE", "/records/:id", async (req, ctx) =>
    memory.command(
      ctx.context,
      "delete",
      parseMemoryInput("delete", { ...body(req), id: id(req) }),
    ),
  );
  route("GET", "/records/:id/history", async (req, ctx) =>
    memory.command(ctx.context, "history", { id: id(req) }),
  );
  for (const action of ["approve", "reject"] as const)
    route("POST", "/records/:id/" + action, async (req, ctx) => {
      if (action === "approve") {
        const current = (await memory.command(ctx.context, "read", { id: id(req) })).record;
        await memory.validateContent(ctx.cwd, ctx.context, pickContent(current), {
          requirePinnedMemory: true,
        });
      }
      return memory.command(ctx.context, action, { ...body(req), id: id(req) });
    });
  route("GET", "/reviews", async (_, ctx) => memory.command(ctx.context, "reviews"));
  route("GET", "/dream/proposals", async (_, ctx) => ({
    proposals: (await memory.command(ctx.context, "reviews")).proposals,
  }));
  route("PATCH", "/dream/proposals/:id", async (req, ctx) =>
    memory.command(
      ctx.context,
      "proposal.update",
      parseMemoryInput("proposal.update", {
        ...body(req),
        proposalId: id(req),
        content: await memory.validateContent(ctx.cwd, ctx.context, body(req).content),
      }),
    ),
  );
  for (const action of ["accept", "reject"] as const)
    route("POST", "/dream/proposals/:id/" + action, async (req, ctx) => {
      if (action === "accept") {
        const proposals = (await memory.command(ctx.context, "reviews")).proposals;
        const proposal = proposals.find((p: { id: string }) => p.id === id(req));
        if (!proposal) throw new MemoryError("not_found", "Proposal not found");
        const { expectedRevision, contentHash } = body(req);
        if (proposal.expectedRevision !== expectedRevision || proposal.contentHash !== contentHash)
          throw new MemoryError("conflict", "Stale proposal; re-evaluation required");
        await memory.validateAdoption(ctx.cwd, ctx.context, proposal.candidate);
      }
      return memory.command(ctx.context, action === "accept" ? "approve" : "reject", {
        ...body(req),
        proposalId: id(req),
      });
    });
  route("GET", "/settings", async (_, ctx) => memory.command(ctx.context, "settings"));
  route("PATCH", "/settings", async (req, ctx) =>
    memory.command(ctx.context, "settings.update", parseMemoryInput("settings.update", body(req))),
  );
  route("GET", "/background-runs", async (_, ctx) => memory.command(ctx.context, "runs"));
  route("POST", "/dream/run", async (_, ctx) => background.enqueue(ctx.context, ctx.cwd));
  route("POST", "/dream/runs/:id/apply", async (req, ctx) =>
    memory.applyRun(ctx.cwd, ctx.context, id(req)),
  );
  route("POST", "/dream/runs/:id/cancel", async (req, ctx) =>
    memory.command(ctx.context, "run.cancel", { id: id(req) }),
  );
  route("POST", "/background-runs/:id/retry", async (req, ctx) =>
    background.retry(ctx.context, ctx.cwd, id(req)),
  );
  route("GET", "/export", async (_, ctx) => memory.command(ctx.context, "export"));
  route("POST", "/agent/settings", async (_, ctx) => memory.command(ctx.context, "settings"));
  route("POST", "/agent/search", async (req, ctx) =>
    memory.command(ctx.context, "agent.search", body(req)),
  );
  route("POST", "/agent/read", async (req, ctx) =>
    memory.command(ctx.context, "read", parseMemoryInput("read", body(req))),
  );
  route("POST", "/agent/recall", async (req, ctx) =>
    memory.recall(ctx.cwd, ctx.context, body(req)),
  );
  route("POST", "/agent/write", async (req, ctx) => {
    if (!(await memory.command(ctx.context, "settings")).enabled)
      throw new MemoryError(
        "conflict",
        "Memory is disabled. Enable Settings → Memory before saving memories.",
      );
    const b = body(req);
    if (b.operation !== "archive")
      b.content = await validateWriteContent(ctx.cwd, ctx.context, b.content);
    return memory.command(ctx.context, "write", b);
  });
}
