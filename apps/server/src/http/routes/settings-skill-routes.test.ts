import Fastify from "fastify";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultErrorHandler } from "../error-handler.js";
import type { RuntimeSkillPolicy } from "../../runtime/agent/agent-runtime-types.js";
import {
  setGlobalSkillPolicy as applyRuntimePolicy,
  type SessionResourceContext,
} from "../../runtime/agent/session/resources.js";
import { SettingsStore } from "../../storage/settings-store.js";
import { registerSettingsSkillRoutes } from "./settings-skill-routes.js";

const apps: ReturnType<typeof Fastify>[] = [];
let root: string;
let workspaces: string[];
let settings: SettingsStore;
const refreshAllRuntimeSkills = vi.fn(async () => undefined);
const setGlobalSkillPolicy = vi.fn(async (_policy: RuntimeSkillPolicy): Promise<void> => {});
const skill = { name: "sample-skill", description: "Global sample" };

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pi-settings-skills-")));
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_SCIENCE_HOME", join(root, "config"));
  vi.stubEnv("PI_SCIENCE_SKILLS_DIR", join(root, "packaged"));
  workspaces = [join(root, "first"), join(root, "second")];
  await Promise.all(workspaces.map((cwd) => mkdir(join(cwd, ".pi-science"), { recursive: true })));
  const builtin = join(root, "packaged", skill.name);
  await mkdir(builtin, { recursive: true });
  await writeFile(
    join(builtin, "SKILL.md"),
    "---\nname: sample-skill\ndescription: Built-in sample\nlicense: MIT\n---\nBuilt-in body",
  );
  settings = new SettingsStore();
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  refreshAllRuntimeSkills.mockReset();
  setGlobalSkillPolicy.mockReset();
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

function app() {
  const instance = Fastify();
  apps.push(instance);
  instance.setErrorHandler(defaultErrorHandler);
  registerSettingsSkillRoutes(
    instance,
    { refreshAllRuntimeSkills, setGlobalSkillPolicy } as never,
    settings,
    async () => workspaces,
  );
  return instance;
}

const url = "/api/settings/skills";
const cwdQuery = (cwd: string) => `?cwd=${encodeURIComponent(cwd)}`;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("Settings skill installation scopes", () => {
  it("lists individual installations and resolves workspace precedence by stable instance id", async () => {
    const server = app();
    const user = await server.inject({ method: "POST", url, payload: { ...skill, scope: "user" } });
    expect(user.statusCode).toBe(200);
    const userId = user.json().skill.skill_id;
    // Existing callers use cwd without an explicit scope.
    for (const cwd of workspaces) {
      const project = await server.inject({
        method: "POST",
        url: url + cwdQuery(cwd),
        payload: { ...skill, description: cwd },
      });
      expect(project.statusCode).toBe(200);
    }

    const global = (await server.inject(url)).json().skills;
    expect(global).toHaveLength(4);
    expect(new Set(global.map((entry: { skill_id: string }) => entry.skill_id)).size).toBe(4);
    expect(global).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "user", writable: true, effective: true }),
        expect.objectContaining({
          source: "builtin",
          writable: false,
          effective: false,
          shadowed_by: userId,
        }),
        ...workspaces.map((workspace) => expect.objectContaining({ source: "project", workspace })),
      ]),
    );

    const first = (await server.inject(url + cwdQuery(workspaces[0]!))).json().skills;
    const winner = first.find((entry: { effective: boolean }) => entry.effective);
    expect(winner).toMatchObject({ source: "project", workspace: workspaces[0] });
    expect(first).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: "user", effective: false, shadowed_by: winner.skill_id }),
        expect.objectContaining({
          source: "builtin",
          effective: false,
          shadowed_by: winner.skill_id,
        }),
      ]),
    );
    const builtinId = global.find(
      (entry: { source: string }) => entry.source === "builtin",
    ).skill_id;
    expect(
      (await server.inject(`${url}/${builtinId}/content${cwdQuery(workspaces[0]!)}`)).json(),
    ).toMatchObject({ source: "builtin", content: expect.stringContaining("Built-in body") });

    const edit = await server.inject({
      method: "PUT",
      url: `${url}/${userId}?scope=user`,
      payload: { ...skill, description: "Updated shared skill" },
    });
    expect(edit.statusCode).toBe(200);
    const remove = await server.inject({ method: "DELETE", url: `${url}/${builtinId}?scope=user` });
    expect(remove.statusCode).toBe(404);
    expect(
      await readFile(join(root, ".pi/agent/skills", skill.name, "SKILL.md"), "utf8"),
    ).toContain("Updated shared skill");
    expect(refreshAllRuntimeSkills).toHaveBeenCalledTimes(4);
  });

  it("validates project cwd and accepts a user upload with no cwd", async () => {
    const server = app();
    const rejected = await server.inject({
      method: "POST",
      url: url + cwdQuery(root),
      payload: { ...skill, scope: "project" },
    });
    expect(rejected.statusCode).toBe(403);
    expect(
      (await server.inject({ method: "POST", url, payload: { ...skill, scope: "builtin" } }))
        .statusCode,
    ).toBe(400);
    const content_base64 = Buffer.from(
      "---\nname: sample-skill\ndescription: Uploaded sample\n---\n",
    ).toString("base64");
    const upload = await server.inject({
      method: "POST",
      url: `${url}/upload/import`,
      payload: { filename: "SKILL.md", content_base64, scope: "user" },
    });
    expect(upload.statusCode).toBe(200);
    const conflict = await server.inject({
      method: "POST",
      url,
      payload: { ...skill, scope: "user" },
    });
    expect(conflict.statusCode).toBe(409);
    expect(refreshAllRuntimeSkills).toHaveBeenCalledTimes(1);
    for (const cwd of workspaces) {
      expect((await server.inject(url + cwdQuery(cwd))).json().skills).toContainEqual(
        expect.objectContaining({
          source: "user",
          effective: true,
          description: "Uploaded sample",
        }),
      );
    }
  });

  it("keeps an invalid installation manageable without letting it shadow a loadable skill", async () => {
    const server = app();
    const cwd = workspaces[0]!;
    const directory = join(cwd, ".pi", "skills", skill.name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "SKILL.md"), "---\nname: [\n---\n");
    const records = (await server.inject(url + cwdQuery(cwd))).json().skills;
    const project = records.find((record: { source: string }) => record.source === "project");
    expect(project).toMatchObject({
      writable: true,
      runtime_discoverable: false,
      effective: false,
      validation: { valid: false },
    });
    expect(records.find((record: { source: string }) => record.source === "builtin")).toMatchObject(
      { effective: true },
    );
    expect(
      (await server.inject({ method: "DELETE", url: `${url}/${project.skill_id}${cwdQuery(cwd)}` }))
        .statusCode,
    ).toBe(200);
  });

  it("keeps older and edited project copies and identifies the installed version after an upgrade", async () => {
    const server = app();
    const skillMarkdown = (version: string, description: string) =>
      `---\nname: sample-skill\ndescription: ${description}\nversion: ${version}\nlicense: MIT\n---\n${description}`;
    await writeFile(
      join(root, "packaged", skill.name, "SKILL.md"),
      skillMarkdown("2.0.0", "Shipped release"),
    );
    for (const [index, detail] of ["Older mirror", "Edited project copy"].entries()) {
      const cwd = workspaces[index]!;
      const folder = join(cwd, ".pi", "skills", skill.name);
      await mkdir(folder, { recursive: true });
      const file = join(folder, "SKILL.md");
      const original = skillMarkdown("1.0.0", detail);
      await writeFile(file, original);
      const { skills } = (await server.inject(url + cwdQuery(cwd))).json();
      const project = skills.find((record: { source: string }) => record.source === "project");
      expect(project).toMatchObject({ version: "1.0.0", effective: true, builtin_conflict: true });
      expect(skills).toContainEqual(
        expect.objectContaining({
          source: "builtin",
          version: "2.0.0",
          effective: false,
          shadowed_by: project.skill_id,
        }),
      );
      expect(await readFile(file, "utf8")).toBe(original);
    }
  });

  it("persists the policy, reports a partial live update and retries all sessions from settings", async () => {
    const server = app();
    const first = vi.fn(async () => ({ success: true }));
    const busy = vi
      .fn(async () => ({ success: true }))
      .mockRejectedValueOnce(new Error("Worker busy"));
    const last = vi.fn(async () => ({ success: true }));
    const context = {
      live: new Map(
        [first, busy, last].map((setSkillPolicy, index) => [
          index,
          { runtime: { setSkillPolicy } },
        ]),
      ),
    } as unknown as SessionResourceContext;
    setGlobalSkillPolicy.mockImplementation((policy) => applyRuntimePolicy(context, policy));
    const next = { mode: "denylist", skills: [skill.name] };
    const attempt = await server.inject({
      method: "PUT",
      url: `${url}/toggle`,
      payload: { name: skill.name, enabled: false },
    });
    expect(attempt.statusCode).toBe(200);
    expect(attempt.json()).toMatchObject({ ok: true, policy: next, runtime_refresh_pending: true });
    expect(await new SettingsStore().read()).toMatchObject({ skill_policy: next });
    expect((await server.inject(url)).json()).toMatchObject({
      policy: next,
      runtime_refresh_pending: true,
    });
    for (const worker of [first, busy, last]) expect(worker).toHaveBeenCalledWith(next);
    const retry = await server.inject({ method: "POST", url: `${url}/refresh` });
    expect(retry.statusCode).toBe(200);
    expect((await server.inject(url)).json().runtime_refresh_pending).toBe(false);
    for (const worker of [first, busy, last]) expect(worker.mock.calls).toEqual([[next], [next]]);
  });

  it("keeps a failed install refresh visible on GET until retry succeeds", async () => {
    const server = app();
    refreshAllRuntimeSkills.mockRejectedValueOnce(new Error("refresh failed"));
    const result = await server.inject({
      method: "POST",
      url,
      payload: { ...skill, scope: "user" },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ ok: true, runtime_refresh_pending: true });
    const reopened = (await server.inject(url)).json();
    expect(reopened).toMatchObject({ runtime_refresh_pending: true });
    expect(reopened.skills).toContainEqual(
      expect.objectContaining({ name: skill.name, source: "user" }),
    );
    expect((await server.inject({ method: "POST", url: `${url}/refresh` })).statusCode).toBe(200);
    expect((await server.inject(url)).json()).toMatchObject({ runtime_refresh_pending: false });
  });

  it("keeps policy synchronization pending when a subsequent file refresh succeeds", async () => {
    const server = app();
    setGlobalSkillPolicy.mockRejectedValueOnce(new Error("Worker busy"));
    const toggle = await server.inject({
      method: "PUT",
      url: `${url}/toggle`,
      payload: { name: skill.name, enabled: false },
    });
    expect(toggle.json()).toMatchObject({ ok: true, runtime_refresh_pending: true });

    const install = await server.inject({
      method: "POST",
      url,
      payload: { ...skill, scope: "user" },
    });
    expect(install.json()).toMatchObject({ ok: true, runtime_refresh_pending: true });
    expect((await server.inject(url)).json()).toMatchObject({ runtime_refresh_pending: true });

    expect((await server.inject({ method: "POST", url: `${url}/refresh` })).statusCode).toBe(200);
    expect((await server.inject(url)).json()).toMatchObject({ runtime_refresh_pending: false });
  });

  it("serializes file and policy refreshes and reports pending while a file refresh is running", async () => {
    const server = app();
    const started = deferred();
    const finish = deferred();
    const retryEntered = deferred();
    server.addHook("onRequest", async (request) => {
      if (request.url === `${url}/refresh`) retryEntered.resolve();
    });
    refreshAllRuntimeSkills.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error("First refresh failed");
    });
    const install = Promise.resolve(
      server.inject({ method: "POST", url, payload: { ...skill, scope: "user" } }),
    );
    let retry: typeof install | undefined;
    try {
      await started.promise;
      expect((await server.inject(url)).json()).toMatchObject({ runtime_refresh_pending: true });
      retry = Promise.resolve(server.inject({ method: "POST", url: `${url}/refresh` }));
      await retryEntered.promise;
      expect((await server.inject(url)).json()).toMatchObject({ runtime_refresh_pending: true });
      expect(refreshAllRuntimeSkills).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
    }

    expect((await install).json()).toMatchObject({ ok: true, runtime_refresh_pending: true });
    expect((await retry)?.statusCode).toBe(200);
    expect(refreshAllRuntimeSkills).toHaveBeenCalledTimes(2);
    expect((await server.inject(url)).json()).toMatchObject({ runtime_refresh_pending: false });
  });

  it.skipIf(process.platform === "win32")(
    "rejects a linked user root and writes no project fallback",
    async () => {
      const server = app();
      const outside = join(root, "elsewhere");
      await mkdir(outside);
      await mkdir(join(root, ".pi"));
      await symlink(outside, join(root, ".pi", "agent"));
      const result = await server.inject({
        method: "POST",
        url: url + cwdQuery(workspaces[0]!),
        payload: { ...skill, scope: "user" },
      });
      expect(result.statusCode).toBe(400);
      await expect(
        readFile(join(outside, "skills", skill.name, "SKILL.md")),
      ).rejects.toHaveProperty("code", "ENOENT");
      await expect(
        readFile(join(workspaces[0]!, ".pi/skills", skill.name, "SKILL.md")),
      ).rejects.toHaveProperty("code", "ENOENT");
      expect(refreshAllRuntimeSkills).not.toHaveBeenCalled();
    },
  );

  it("persists the same name policy across installations and preserves configured paths", async () => {
    const server = app();
    const configured = join(root, "extra");
    await settings.update((data) => {
      data.skill_paths = [configured];
    });
    await server.inject({ method: "POST", url, payload: { ...skill, scope: "user" } });
    const toggle = await server.inject({
      method: "PUT",
      url: `${url}/toggle`,
      payload: { name: skill.name, enabled: false },
    });
    expect(toggle.statusCode).toBe(200);
    expect(setGlobalSkillPolicy).toHaveBeenCalledWith({ mode: "denylist", skills: [skill.name] });
    const list = (await server.inject(url + cwdQuery(workspaces[0]!))).json().skills;
    expect(list.map((entry: { enabled: boolean }) => entry.enabled)).toEqual([false, false]);
    expect(await new SettingsStore().read()).toMatchObject({
      skill_policy: { mode: "denylist", skills: [skill.name] },
      skill_paths: [configured],
    });
  });
});
