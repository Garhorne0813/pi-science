import type { FastifyInstance } from "fastify";
import type { WorkspaceEnvironmentService } from "../../runtime/workspace/workspace-environment.js";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import { z } from "zod";

const packageSpecSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^[^-]/, "Package specs must not start with '-'");

const createEnvironmentSchema = z.object({
  name: z.string().min(1).max(64),
  display_name: z.string().min(1).max(100).optional(),
  language: z.enum(["python", "r"]).optional(),
  packages: z.array(packageSpecSchema).max(200).optional(),
  preset: z.enum(["python-minimal", "python-data", "python-science", "r-minimal"]).optional(),
  supersedes_revision_id: z.string().min(1).optional(),
});

const bindEnvironmentSchema = z.object({ revision_id: z.string().min(1) });

const installPackagesSchema = z.object({
  manager: z.enum(["pip", "conda"]),
  expected_revision_id: z.string().trim().min(1).max(128),
  packages: z.array(packageSpecSchema).min(1).max(200),
});

async function workspace(request: { query: unknown }): Promise<string> {
  const value = (request.query as { cwd?: unknown }).cwd;
  return validateWorkspaceCwd(typeof value === "string" ? value : "");
}

export function registerEnvironmentRoutes(
  app: FastifyInstance,
  environments: WorkspaceEnvironmentService,
): void {
  app.get("/api/environments", async () => ({ environments: await environments.list() }));

  app.get("/api/environments/presets", async () => ({ presets: environments.listPresets() }));

  app.delete<{ Params: { revision_id: string } }>(
    "/api/environments/:revision_id",
    async (request, reply) => {
      try {
        const revision = await environments.deleteRevision(request.params.revision_id);
        if (!revision)
          return reply
            .code(404)
            .send({ error: `Environment revision not found: ${request.params.revision_id}` });
        return { ok: true, revision_id: revision.revision_id };
      } catch (error) {
        const code =
          typeof error === "object" && error && "code" in error ? String(error.code) : "";
        return reply
          .code(code === "environment_not_deletable" ? 409 : 500)
          .send({ error: error instanceof Error ? error.message : String(error) });
      }
    },
  );

  app.post("/api/environments", async (request, reply) => {
    const parsed = createEnvironmentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid environment request" });
    try {
      return await environments.create(parsed.data);
    } catch (error) {
      return reply
        .code(500)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/environments/workspace", async (request, reply) => {
    try {
      return await environments.status(await workspace(request));
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
  });

  app.get("/api/environments/workspace/node-status", async (request, reply) => {
    try {
      return await environments.nodeStatus(await workspace(request));
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
  });
  app.post("/api/environments/workspace", async (request, reply) => {
    let cwd: string;
    try {
      cwd = await workspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    try {
      return await environments.ensure(cwd);
    } catch (error) {
      return reply
        .code(500)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.put("/api/environments/workspace", async (request, reply) => {
    const parsed = bindEnvironmentSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: "Invalid environment binding request" });
    let cwd: string;
    try {
      cwd = await workspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    try {
      return await environments.bind(cwd, parsed.data.revision_id);
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/environments/workspace/packages", async (request, reply) => {
    const parsed = installPackagesSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid package install request" });
    let cwd: string;
    try {
      cwd = await workspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    try {
      return await environments.installPackages(cwd, {
        manager: parsed.data.manager,
        packages: parsed.data.packages,
        expectedRevisionId: parsed.data.expected_revision_id,
      });
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/environments/workspace/rollback", async (request, reply) => {
    let cwd: string;
    try {
      cwd = await workspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    try {
      return await environments.rollback(cwd);
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
