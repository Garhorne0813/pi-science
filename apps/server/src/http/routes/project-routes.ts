import { ApplicationError } from "../../modules/application-error.js";
import { applicationErrorStatus } from "../application-error.js";
import { legacyArchives, exportLegacyArchive } from "../../project-review/legacy-archives.js";

import type { FastifyInstance } from "fastify";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import type { MemoryService } from "../../memory/service.js";
import {
  queueScienceReview,
  readScienceReview,
  scienceReviewEnabled,
  scienceReviewView,
} from "../../project-review/science-review.js";
import type { MemoryBackground } from "../../memory/background.js";
export function registerProjectRoutes(
  app: FastifyInstance,
  memory: MemoryService,
  background: MemoryBackground,
): void {
  app.route({
    method: ["GET", "POST"],
    url: "/api/project-knowledge/science-review",
    handler: async (req, reply) => {
      const params = (req.method === "GET" ? req.query : (req.body ?? {})) as {
        cwd?: unknown;
        session_id?: unknown;
        trigger?: unknown;
        turn_id?: unknown;
        message_id?: unknown;
      };
      if (
        typeof params.cwd !== "string" ||
        typeof params.session_id !== "string" ||
        !params.session_id
      )
        return reply.code(400).send({ error: "cwd and session_id are required" });
      const turnId =
        typeof params.turn_id === "string" && params.turn_id ? params.turn_id : undefined;
      const messageId =
        typeof params.message_id === "string" && params.message_id ? params.message_id : undefined;
      if (req.method === "GET" && !turnId && !messageId)
        return reply.code(400).send({ error: "turn_id or message_id is required" });
      if (params.trigger === "auto" && !turnId)
        return reply.code(400).send({ error: "turn_id is required for automatic review" });
      try {
        if (req.method === "GET") {
          return {
            review: scienceReviewView(
              await readScienceReview(memory, params.cwd, params.session_id, { turnId, messageId }),
            ),
          };
        }
        if (params.trigger === "auto" && !scienceReviewEnabled())
          return { status: "skipped", reason: "science_review_disabled" };
        const run = await queueScienceReview(memory, background, params.cwd, params.session_id, {
          turnId,
          messageId,
          manual: params.trigger !== "auto" && Boolean(turnId || messageId),
        });
        return scienceReviewView(run);
      } catch (error) {
        if (error instanceof ApplicationError)
          return reply.code(applicationErrorStatus(error)).send({ error: error.message });
        const status = (error as { statusCode?: number }).statusCode;
        if (status) return reply.code(status).send({ error: (error as Error).message });
        throw error;
      }
    },
  });
  app.get("/api/project/archives", async (req) => {
    const cwd = await projectWorkspace((req.query as { cwd?: string }).cwd ?? ".");
    return { archives: await legacyArchives(cwd) };
  });
  app.post<{ Params: { id: string } }>("/api/project/archives/:id/export", async (req, reply) => {
    const cwd = await projectWorkspace((req.query as { cwd?: string }).cwd ?? ".");
    const archive = await exportLegacyArchive(cwd, req.params.id);
    return archive ? { archive } : reply.code(404).send({ error: "Archive not found" });
  });
}

// Preserve Fastify's native 403 response when the project routes are used standalone.
async function projectWorkspace(value: string) {
  try {
    return await validateWorkspaceCwd(value);
  } catch (error) {
    throw Object.assign(new Error(String(error)), { statusCode: 403 });
  }
}
