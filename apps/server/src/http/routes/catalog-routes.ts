import { ApplicationError } from "../../modules/application-error.js";
import { applicationErrorStatus } from "../application-error.js";
import {
  createWorkspace,
  deleteWorkspace,
  expandUserPath,
  listWorkspaces,
  openWorkspace,
  rebindWorkspace,
  renameWorkspace,
} from "../../runtime/workspace/workspace-catalog.js";
export { expandUserPath } from "../../runtime/workspace/workspace-catalog.js";
import { workspaceErrorHandler } from "../error-handler.js";
import { requireQueryWorkspace } from "../workspace-context.js";
import { realpath, stat } from "node:fs/promises";
import {
  probeComputeMachine,
  type ComputeProbeInput,
} from "../../runtime/workspace/compute-probe.js";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";
import { configPath, readJson, workspaceFile, writeJsonAtomic } from "../../storage/persistence.js";
import { sessionRepository } from "../../runtime/agent/agent-session-repository.js";
import {
  catalog as skillCatalog,
  getSkillContent,
  getSkillInfo,
  validateDirectory as validateSkillDir,
} from "../../catalog/skill-catalog.js";
import { probeRequirements } from "../../catalog/skill-requirements.js";
import type { NodeSessionService } from "../../runtime/node/node-session-service.js";
import type { JobCoordinator } from "../../runtime/jobs/job-coordinator.js";
import type { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import { findExecutable, pathIsInside } from "../../support/platform-utils.js";
import { defaultPythonExecutable } from "../../runtime/workspace/workspace-environment.js";
import { WorkspaceActivityCache } from "../../storage/workspace-activity.js";

export function catalogToolCommands(
  environment: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): ReadonlyArray<readonly [string, string]> {
  return [
    ["python", defaultPythonExecutable(environment, platform)],
    ["Node.js", "node"],
    ["Git", "git"],
  ];
}

async function workspaceResponse<T>(reply: FastifyReply, operation: Promise<T>) {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof ApplicationError && error.code === "workspace_catalog")
      return reply.code(applicationErrorStatus(error)).send({ error: error.message });
    throw error;
  }
}

export function registerCatalogRoutes(
  app: FastifyInstance,
  jobs?: JobCoordinator,
  workspaceRepository?: WorkspaceRepository,
  sessions?: Pick<NodeSessionService, "hasActiveOperations" | "closeIdleWorkspace">,
  repository = sessionRepository,
): void {
  void app.register(async (scope) => {
    scope.setErrorHandler(workspaceErrorHandler);
    registerRoutes(scope, jobs, workspaceRepository, sessions, repository);
  });
}

function registerRoutes(
  app: FastifyInstance,
  jobs?: JobCoordinator,
  workspaceRepository?: WorkspaceRepository,
  sessions?: Pick<NodeSessionService, "hasActiveOperations" | "closeIdleWorkspace">,
  repository = sessionRepository,
): void {
  const activity = new WorkspaceActivityCache((workspace, err) =>
    app.log.warn({ err, workspace }, "Workspace file activity refresh failed or was limited"),
  );
  app.addHook("onClose", async () => {
    activity.close();
  });
  // ── Skills (delegated to skill-catalog service) ──
  app.get("/api/skills", async (request) => {
    const root = await requireQueryWorkspace(request.query);
    return skillCatalog(root);
  });
  app.get<{ Params: { skill_id: string } }>("/api/skills/:skill_id", async (request, reply) => {
    const root = await requireQueryWorkspace(request.query);
    const item = await getSkillInfo(request.params.skill_id, root);
    return item ?? reply.code(404).send({ error: "Skill not found" });
  });
  app.get<{ Params: { skill_id: string } }>(
    "/api/skills/:skill_id/readiness",
    async (request, reply) => {
      const root = await requireQueryWorkspace(request.query);
      const item = await getSkillInfo(request.params.skill_id, root);
      if (!item) return reply.code(404).send({ error: "Skill not found" });
      return probeRequirements(item.skill_id, item.requirements);
    },
  );
  // Read-only preview of the effective SKILL.md (project > user > builtin).
  // The path is never client-supplied: the winning discovery record is
  // resolved with realpath containment inside its source root.
  app.get<{ Params: { skill_id: string } }>(
    "/api/skills/:skill_id/content",
    async (request, reply) => {
      const root = await requireQueryWorkspace(request.query);
      const result = await getSkillContent(request.params.skill_id, root);
      if (!result.ok) {
        if (result.error === "not-found") return reply.code(404).send({ error: "Skill not found" });
        if (result.error === "unavailable")
          return reply.code(403).send({ error: "Skill content unavailable" });
        return reply.code(413).send({ error: "Skill content exceeds the size limit" });
      }
      return result.content;
    },
  );
  app.get("/api/skills/tools", async () => {
    return Promise.all(
      catalogToolCommands().map(async ([name, command]) => {
        return { name, found: Boolean(await findExecutable(command)) };
      }),
    );
  });
  app.post("/api/skills/validate", async (request, reply) => {
    const root = await requireQueryWorkspace(request.query);
    const pathValue = (request.query as { path?: string }).path;
    let target = pathValue
      ? isAbsolute(pathValue) || pathValue.startsWith("~/") || pathValue.startsWith("~\\")
        ? expandUserPath(pathValue)
        : resolve(root, pathValue)
      : join(root, ".pi", "skills");
    try {
      const info = await stat(target);
      target = info.isFile() ? dirname(await realpath(target)) : await realpath(target);
    } catch {
      /* let scanner return no skills */
    }
    if (
      !pathIsInside(root, target, true) ||
      target.split(/[\\/]/).some((part) => part.toLowerCase() === ".pi-science")
    ) {
      return reply.code(403).send({ error: "Skill path must remain inside the workspace" });
    }
    const validations = await validateSkillDir(target);
    return {
      valid: validations.length > 0 && validations.every((v) => v.valid),
      validations,
    };
  });

  // ── Workspaces ──
  const catalog = { activity, workspaceRepository, jobs, sessions, repository };
  app.get("/api/workspaces", () => listWorkspaces(catalog));
  app.post("/api/workspaces", (request, reply) => {
    const body = (request.body ?? {}) as { name?: unknown };
    return workspaceResponse(reply, createWorkspace(catalog, body.name));
  });
  app.post("/api/workspaces/open", (request, reply) => {
    const body = (request.body ?? {}) as { path?: unknown };
    return workspaceResponse(reply, openWorkspace(catalog, body.path));
  });
  app.post("/api/workspaces/rename", (request, reply) => {
    const body = (request.body ?? {}) as { path?: unknown; name?: unknown };
    return workspaceResponse(reply, renameWorkspace(catalog, body.path, body.name));
  });
  if (workspaceRepository) {
    app.post("/api/workspaces/rebind", (request, reply) => {
      const body = (request.body ?? {}) as {
        project_id?: unknown;
        source?: unknown;
        destination?: unknown;
      };
      const { project_id: id, source, destination } = body;
      if (typeof id !== "string" || typeof source !== "string" || typeof destination !== "string")
        return reply.code(400).send({ error: "Project ID and both paths are required" });
      return workspaceResponse(reply, rebindWorkspace(catalog, id, source, destination));
    });
  }
  app.get("/api/workspaces/pinned", async () => ({
    paths: workspaceRepository
      ? (await workspaceRepository.listPinned()).map((location) => location.path)
      : await readJson<string[]>(configPath("pinned.json"), []),
  }));
  app.post("/api/workspaces/pin", async (request) => {
    const path = String(((request.body ?? {}) as { path?: unknown }).path ?? "");
    if (workspaceRepository) {
      const requested = resolve(path);
      const available = await stat(requested).then(
        (entry) => entry.isDirectory(),
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
          return false;
        },
      );
      if (available) {
        await workspaceRepository.rememberWorkspace(requested, {
          pinned: true,
          preservePath: true,
        });
      } else {
        await workspaceRepository.rememberMissing(requested, { pinned: true, preservePath: true });
      }
    } else {
      const paths = await readJson<string[]>(configPath("pinned.json"), []);
      if (!paths.includes(path)) paths.push(path);
      await writeJsonAtomic(configPath("pinned.json"), paths);
    }
    return { ok: true, pinned: true };
  });
  app.post("/api/workspaces/unpin", async (request) => {
    const path = String(((request.body ?? {}) as { path?: unknown }).path ?? "");
    if (workspaceRepository) await workspaceRepository.setPinnedPath(path, false, true);
    else {
      const paths = (await readJson<string[]>(configPath("pinned.json"), [])).filter(
        (item) => item !== path,
      );
      await writeJsonAtomic(configPath("pinned.json"), paths);
    }
    return { ok: true, pinned: false };
  });
  app.delete("/api/workspaces/delete", (request, reply) => {
    const body = (request.body ?? {}) as { path?: unknown };
    return workspaceResponse(reply, deleteWorkspace(catalog, body.path));
  });

  // ── Compute machine registry ──
  app.get("/api/compute/machines", async (request) => {
    const root = await requireQueryWorkspace(request.query);
    const value = await readJson<{ machines?: unknown[] }>(workspaceFile(root, "compute.json"), {});
    return { machines: Array.isArray(value.machines) ? value.machines : [] };
  });
  app.post("/api/compute/machines", async (request, reply) => {
    const root = await requireQueryWorkspace(request.query);
    const machine = (request.body ?? {}) as Record<string, unknown>;
    if (!machine.host) return reply.code(400).send({ error: "host is required" });
    const port = Number(machine.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return reply.code(400).send({ error: "port must be between 1 and 65535" });
    const path = workspaceFile(root, "compute.json");
    const current = await readJson<{ machines?: Record<string, unknown>[] }>(path, {});
    const machines = Array.isArray(current.machines) ? current.machines : [];
    const { password: _password, ...safeMachine } = machine;
    const item = {
      ...safeMachine,
      port,
      identity_file: String(machine.identity_file ?? "~/.ssh/id_rsa"),
      auth_method: machine.auth_method === "password" ? "password" : "key",
      label: String(machine.label ?? machine.host),
    };
    const next = [...machines.filter((row) => row.label !== item.label), item];
    await writeJsonAtomic(path, { machines: next });
    return { ok: true, machines: next };
  });
  app.delete<{ Params: { label: string } }>("/api/compute/machines/:label", async (request) => {
    const root = await requireQueryWorkspace(request.query);
    const path = workspaceFile(root, "compute.json");
    const current = await readJson<{ machines?: Record<string, unknown>[] }>(path, {});
    await writeJsonAtomic(path, {
      machines: (current.machines ?? []).filter((row) => row.label !== request.params.label),
    });
    return { ok: true };
  });
  app.post("/api/compute/probe", async (request) => {
    await requireQueryWorkspace(request.query);
    return probeComputeMachine((request.body ?? {}) as ComputeProbeInput);
  });
  app.post("/api/compute/run", async () => ({
    ok: false,
    error: "Remote dispatch requires a configured executor",
  }));

  // ── Citations ──
  app.post("/api/citations/normalize", async (request) => {
    const identifiers = Array.isArray(
      ((request.body ?? {}) as { identifiers?: unknown }).identifiers,
    )
      ? (request.body as { identifiers: unknown[] }).identifiers
      : [];
    const citations = identifiers.map((value) => {
      const text = String(value).trim();
      const doi = text.replace(/^https?:\/\/doi\.org\//i, "");
      return {
        identifier: text,
        doi: doi.toLowerCase().startsWith("10.") ? doi : null,
        title: null,
        authors: [],
        year: null,
        source: text.includes("10.") ? "doi" : "unknown",
      };
    });
    return { citations, errors: [] };
  });

  // ── Agent profiles & reviews ──
  app.get("/api/agent-profiles", async () => ({
    profiles: [
      {
        name: "SCIENCE",
        display_name: "Science Agent",
        description: "General scientific workbench agent",
        unrestricted: true,
        source: "builtin",
      },
      {
        name: "RESULT_REVIEWER",
        display_name: "Result Reviewer",
        description: "Read-only transcript and artifact consistency reviewer",
        skills: ["literature-review"],
        read_scope: ["workspace", "transcript", "artifacts"],
        write_scope: [],
        source: "builtin",
      },
      {
        name: "BOOKMARKER",
        display_name: "Transcript Bookmarker",
        description: "Selects durable navigation breadcrumbs",
        skills: [],
        read_scope: ["transcript"],
        write_scope: ["bookmarks"],
        source: "builtin",
      },
    ],
  }));
  app.get("/api/result-reviews", async (request) => {
    const root = await requireQueryWorkspace(request.query);
    const { readJsonLines, workspaceFile } = await import("../../storage/persistence.js");
    return {
      reviews: await readJsonLines<Record<string, unknown>>(
        workspaceFile(root, "result-reviews.jsonl"),
      ),
    };
  });
  app.post("/api/result-reviews", async (request, reply) => {
    const root = await requireQueryWorkspace(request.query);
    const sessionId = String((request.query as { session_id?: unknown }).session_id ?? "");
    if (!sessionId) return reply.code(400).send({ error: "session_id is required" });
    const messages = await repository.messages(root, sessionId);
    const text = messages
      .flatMap((message) => message.content)
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("\n");
    const findings =
      /\b(ran|executed|tested|verified|measured|computed)\b/i.test(text) &&
      !messages.some((message) =>
        message.content.some((part) => part.type === "toolCall" || part.type === "toolResult"),
      )
        ? [
            {
              severity: "fail",
              kind: "unsupported_execution_claim",
              message:
                "Transcript claims an execution or verification action but contains no corresponding tool record.",
            },
          ]
        : [];
    const result = {
      review_id: `review_${Date.now()}`,
      session_id: sessionId,
      status: findings.length ? "fail" : "pass",
      findings,
      checked_messages: messages.length,
      created_at: Date.now() / 1000,
    };
    const { appendJsonLine, workspaceFile } = await import("../../storage/persistence.js");
    await appendJsonLine(workspaceFile(root, "result-reviews.jsonl"), result);
    return result;
  });
  app.post("/api/bookmarks", async (request, reply) => {
    const root = await requireQueryWorkspace(request.query);
    const sessionId = String((request.query as { session_id?: unknown }).session_id ?? "");
    if (!sessionId) return reply.code(400).send({ error: "session_id is required" });
    const messages = await repository.messages(root, sessionId);
    const bookmarks = messages
      .filter((message) =>
        message.content.some(
          (part) =>
            typeof part.text === "string" &&
            /\b(result|conclusion|finding|decision|saved|created|verified|completed|结果|结论|决定|已保存|已生成)\b/i.test(
              part.text,
            ),
        ),
      )
      .slice(-2)
      .map((message) => ({
        session_id: sessionId,
        message_id: message.id,
        quote: message.content
          .map((part) => (typeof part.text === "string" ? part.text : ""))
          .join("")
          .slice(0, 500),
      }));
    const { appendJsonLine, workspaceFile } = await import("../../storage/persistence.js");
    await appendJsonLine(workspaceFile(root, "bookmarks.jsonl"), {
      session_id: sessionId,
      created_at: Date.now() / 1000,
      bookmarks,
    });
    return { session_id: sessionId, bookmarks };
  });
}
