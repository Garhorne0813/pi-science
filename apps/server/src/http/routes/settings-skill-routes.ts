import { workspaceErrorHandler } from "../error-handler.js";
import { requireWorkspace } from "../workspace-context.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { realpath } from "node:fs/promises";
import type { NodeSessionService } from "../../runtime/node/node-session-service.js";
import { SettingsStore, type SettingsData as Settings } from "../../storage/settings-store.js";
import { getSkillContent } from "../../catalog/skill-catalog.js";
import type { SkillTarget } from "../../catalog/skill-sources.js";
import { ApplicationError } from "../../modules/application-error.js";
import {
  createProjectSkill,
  deleteProjectSkill,
  importGithubSkills,
  importSkillBundle,
  MAX_UPLOAD_BYTES,
  previewGithubSkills,
  previewSkillUpload,
  updateProjectSkill,
} from "../../catalog/project-skill-service.js";
import { knownWorkspacePaths } from "../../runtime/workspace/workspace-catalog.js";
import type { RuntimeSkillPolicy } from "../../runtime/agent/agent-runtime-types.js";
import { storedSkillPolicy, skillEnabled, toggledSkillPolicy } from "../../catalog/skill-policy.js";
import { unifiedSkillCatalog } from "../../catalog/managed-skill-catalog.js";
import { query } from "./settings-response.js";

function runtimeSkillFailure(reply: FastifyReply, error: unknown): FastifyReply {
  const code =
    typeof error === "object" && error && "code" in error ? String(error.code) : "runtime_error";
  const status =
    code === "runtime_busy"
      ? 409
      : code === "runtime_skill_control_unavailable"
        ? 501
        : code === "unknown_runtime_skills"
          ? 400
          : 502;
  return reply
    .code(status)
    .send({ ok: false, code, error: error instanceof Error ? error.message : String(error) });
}

async function installationTarget(request: {
  query: unknown;
  body?: unknown;
}): Promise<SkillTarget> {
  const cwd = query(request, "cwd", "");
  const scope =
    (request.body as { scope?: unknown } | null)?.scope ?? query(request, "scope", "project");
  if (scope === "user") return { scope };
  if (scope !== "project")
    throw new ApplicationError(
      "invalid_input",
      "invalid_skill_scope",
      "Unknown skill installation scope",
    );
  return { scope, cwd: await requireWorkspace(cwd) };
}

function skillInput(body: Record<string, unknown>, name: string) {
  return {
    name,
    description: String(body.description ?? ""),
    body: typeof body.body === "string" ? body.body : undefined,
    ...(typeof body.version === "string" ? { version: body.version } : {}),
    ...(typeof body.license === "string" ? { license: body.license } : {}),
    ...(typeof body.category === "string" ? { category: body.category } : {}),
    ...(Array.isArray(body.requirements)
      ? {
          requirements: body.requirements as Array<{
            name: string;
            kind?: string;
            optional?: boolean;
            version?: string | null;
          }>,
        }
      : {}),
  };
}

export function registerSettingsSkillRoutes(
  app: FastifyInstance,
  nodeSessionService: NodeSessionService,
  settingsStore: SettingsStore,
  listWorkspaces: () => Promise<string[]> = knownWorkspacePaths,
): void {
  void app.register(async (scope) => {
    scope.setErrorHandler(workspaceErrorHandler);
    registerRoutes(scope, nodeSessionService, settingsStore, listWorkspaces);
  });
}

function registerRoutes(
  app: FastifyInstance,
  nodeSessionService: NodeSessionService,
  settingsStore: SettingsStore,
  listWorkspaces: () => Promise<string[]>,
): void {
  const load = () => settingsStore.read();
  const mutate = <T>(operation: (config: Settings) => T | Promise<T>) =>
    settingsStore.update(operation, { skipUnchanged: true });
  let runtimeQueue: Promise<unknown> = Promise.resolve();
  let queuedFileRefreshes = 0;
  let fileSyncPending = false;
  let policySyncPending = false;

  function withRuntimeQueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = runtimeQueue.then(operation, operation);
    runtimeQueue = result;
    return result;
  }

  function isRuntimeRefreshPending(): boolean {
    return queuedFileRefreshes > 0 || fileSyncPending || policySyncPending;
  }

  function pendingResponse() {
    return isRuntimeRefreshPending() ? { runtime_refresh_pending: true } : {};
  }

  async function refreshRuntimeFiles() {
    try {
      await nodeSessionService.refreshAllRuntimeSkills();
      fileSyncPending = false;
    } catch (error) {
      fileSyncPending = true;
      throw error;
    }
  }

  function refreshAfterMutation<T extends object>(result: T) {
    // A write can finish while another refresh is already running. Count it
    // before queuing so that the older attempt cannot clear its pending status.
    queuedFileRefreshes++;
    return withRuntimeQueue(async () => {
      try {
        await refreshRuntimeFiles();
      } catch (error) {
        app.log.warn({ err: error }, "Skill files changed but refreshing active sessions failed");
      } finally {
        queuedFileRefreshes--;
      }
      return { ok: true, ...result, ...pendingResponse() };
    });
  }

  async function syncPolicy(policy: RuntimeSkillPolicy) {
    const failures: unknown[] = [];
    policySyncPending = true;
    await refreshRuntimeFiles().catch((error) => failures.push(error));
    try {
      await nodeSessionService.setGlobalSkillPolicy(policy);
      policySyncPending = false;
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw failures[0];
  }

  async function syncSavedPolicy(policy: RuntimeSkillPolicy) {
    try {
      await syncPolicy(policy);
    } catch (error) {
      app.log.warn(
        { err: error },
        "Skill policy saved but active sessions still need synchronization",
      );
    }
    return pendingResponse();
  }

  async function workspacePaths(): Promise<string[]> {
    const paths = await Promise.all(
      (await listWorkspaces()).map((cwd) => realpath(cwd).catch(() => null)),
    );
    return [...new Set(paths.filter((cwd) => cwd !== null))];
  }

  app.get("/api/settings/skills", async (request) => {
    const cwdValue = query(request, "cwd", "");
    const cwd = cwdValue ? await requireWorkspace(cwdValue) : undefined;
    const config = await load();
    const policy = storedSkillPolicy(config);
    const workspaces = cwd ? [cwd] : await workspacePaths();
    const discovered = await unifiedSkillCatalog(workspaces, config.skill_paths, cwd);
    const skills = discovered.map((skill) => ({
      ...skill,
      enabled: skillEnabled(policy, skill.name),
    }));
    return {
      skills,
      workspaces,
      policy,
      configured: policy.mode !== "inherit",
      runtime_refresh_pending: isRuntimeRefreshPending(),
    };
  });
  app.get<{ Params: { skill_id: string } }>(
    "/api/settings/skills/:skill_id/content",
    async (request, reply) => {
      const cwdValue = query(request, "cwd", "");
      const cwd = cwdValue ? await requireWorkspace(cwdValue) : undefined;
      const result = await getSkillContent(
        request.params.skill_id,
        cwd,
        (await load()).skill_paths,
      );
      if (result.ok) return result.content;
      const status =
        result.error === "not-found" ? 404 : result.error === "unavailable" ? 403 : 413;
      return reply.code(status).send({ error: result.error });
    },
  );
  app.put("/api/settings/skills/toggle", async (request, reply) => {
    const body = (request.body ?? {}) as { name?: unknown; enabled?: unknown };
    const name = String(body.name ?? "").trim();
    const cwdValue = query(request, "cwd", "");
    const workspace = cwdValue ? await requireWorkspace(cwdValue) : undefined;
    const discovered = await unifiedSkillCatalog(
      workspace ? [workspace] : await workspacePaths(),
      (await load()).skill_paths,
      workspace,
    );
    if (!name || !discovered.some((skill) => skill.name === name))
      return reply.code(400).send({
        ok: false,
        code: "unknown_runtime_skills",
        error: `Unknown runtime skill: ${name || "(empty)"}`,
      });
    try {
      return await withRuntimeQueue(async () => {
        const policy = await mutate((config) => {
          const next = toggledSkillPolicy(storedSkillPolicy(config), name, body.enabled === true);
          config.skill_policy = next;
          delete config.skill_policies;
          delete config.skills_configured;
          return next;
        });
        return {
          ok: true,
          policy,
          configured: policy.mode !== "inherit",
          ...(await syncSavedPolicy(policy)),
        };
      });
    } catch (error) {
      return runtimeSkillFailure(reply, error);
    }
  });
  app.post("/api/settings/skills/refresh", async (_request, reply) => {
    try {
      return await withRuntimeQueue(async () => {
        const policy = storedSkillPolicy(await load());
        await syncPolicy(policy);
        return { ok: true, policy, configured: policy.mode !== "inherit", ...pendingResponse() };
      });
    } catch (error) {
      return runtimeSkillFailure(reply, error);
    }
  });
  app.delete("/api/settings/skills", async (_request, reply) => {
    const policy: RuntimeSkillPolicy = { mode: "inherit" };
    try {
      return await withRuntimeQueue(async () => {
        await mutate((config) => {
          delete config.skill_policy;
          delete config.skill_policies;
          delete config.skills_configured;
        });
        return {
          ok: true,
          policy,
          configured: false,
          message: "Skills reset to auto-discover mode",
          ...(await syncSavedPolicy(policy)),
        };
      });
    } catch (error) {
      return runtimeSkillFailure(reply, error);
    }
  });
  app.post("/api/settings/skills", async (request, reply) => {
    const target = await installationTarget(request);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const input = skillInput(body, String(body.name ?? ""));
    try {
      const skill = await createProjectSkill(target, input.name, input);
      return refreshAfterMutation({ skill });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already exists/i.test(message))
        return reply.code(409).send({ ok: false, error: message });
      if (/not found/i.test(message)) return reply.code(404).send({ ok: false, error: message });
      return reply.code(400).send({ ok: false, error: message });
    }
  });
  app.put<{ Params: { skill_id: string } }>(
    "/api/settings/skills/:skill_id",
    async (request, reply) => {
      const target = await installationTarget(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const input = skillInput(body, request.params.skill_id);
      try {
        const skill = await updateProjectSkill(target, request.params.skill_id, input);
        return refreshAfterMutation({ skill });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not found/i.test(message)) return reply.code(404).send({ ok: false, error: message });
        return reply.code(400).send({ ok: false, error: message });
      }
    },
  );
  app.delete<{ Params: { skill_id: string } }>(
    "/api/settings/skills/:skill_id",
    async (request, reply) => {
      const target = await installationTarget(request);
      try {
        const result = await deleteProjectSkill(target, request.params.skill_id);
        return refreshAfterMutation(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not found/i.test(message)) return reply.code(404).send({ ok: false, error: message });
        return reply.code(400).send({ ok: false, error: message });
      }
    },
  );
  app.post("/api/settings/skills/upload/preview", async (request, reply) => {
    const body = (request.body ?? {}) as { filename?: unknown; content_base64?: unknown };
    const filename = String(body.filename ?? "");
    const content = Buffer.from(String(body.content_base64 ?? ""), "base64");
    if (!filename || content.length === 0)
      return reply.code(400).send({ ok: false, error: "filename and content_base64 are required" });
    if (content.length > MAX_UPLOAD_BYTES)
      return reply.code(413).send({ ok: false, error: "Skill upload exceeds the size limit" });
    try {
      const candidates = await previewSkillUpload(filename, content);
      return { ok: true, candidates };
    } catch (error) {
      return reply
        .code(400)
        .send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post("/api/settings/skills/upload/import", async (request, reply) => {
    const target = await installationTarget(request);
    const body = (request.body ?? {}) as {
      filename?: unknown;
      content_base64?: unknown;
      root_path?: unknown;
    };
    const filename = String(body.filename ?? "");
    const content = Buffer.from(String(body.content_base64 ?? ""), "base64");
    const rootPath = String(body.root_path ?? ".");
    if (!filename || content.length === 0)
      return reply.code(400).send({ ok: false, error: "filename and content_base64 are required" });
    if (content.length > MAX_UPLOAD_BYTES)
      return reply.code(413).send({ ok: false, error: "Skill upload exceeds the size limit" });
    try {
      const skill = await importSkillBundle(target, filename, content, rootPath);
      return refreshAfterMutation({ skill });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/already exists/i.test(message))
        return reply.code(409).send({ ok: false, error: message });
      return reply.code(400).send({ ok: false, error: message });
    }
  });
  app.post("/api/settings/skills/import-github/preview", async (request, reply) => {
    const body = (request.body ?? {}) as { repo?: unknown };
    const repo = String(body.repo ?? "");
    if (!repo) return reply.code(400).send({ ok: false, error: "GitHub repository is required" });
    try {
      const candidates = await previewGithubSkills(repo);
      return { ok: true, candidates };
    } catch (error) {
      return reply
        .code(400)
        .send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post("/api/settings/skills/import-github/import", async (request, reply) => {
    const target = await installationTarget(request);
    const body = (request.body ?? {}) as { repo?: unknown; selected?: unknown };
    const repo = String(body.repo ?? "");
    const selected = Array.isArray(body.selected) ? body.selected.map(String).filter(Boolean) : [];
    if (!repo || selected.length === 0)
      return reply.code(400).send({ ok: false, error: "repo and selected skills are required" });
    try {
      const result = await importGithubSkills(target, repo, selected);
      return result.imported.length ? refreshAfterMutation(result) : { ok: true, ...result };
    } catch (error) {
      return reply
        .code(400)
        .send({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}
