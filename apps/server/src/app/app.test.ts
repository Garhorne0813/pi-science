import { createHash, randomUUID } from "node:crypto";
import { readSessionApproval } from "../runtime/sandbox/session-approval.js";
import {
  backupState,
  restoreStateBackup,
  verifyStateBackup,
} from "../storage/sqlite/state-backup.js";
import { workspaceStateRoot } from "../storage/persistence.js";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { sessionFixturePath, writeSessionFixture } from "../support/session-test-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./app.js";
import { createServerModules } from "./server-modules.js";
import type { ServerConfig } from "../config/config.js";
import type {
  KernelExecuteOptions,
  NodeKernelManager,
} from "../runtime/kernel/node-kernel-manager.js";
import { modelConfigSnapshotSchema } from "@pi-science/contracts";
import { ModelConfigService } from "../model-config/model-config-service.js";
import { InMemorySqliteStateStore, SqliteStateStore } from "../storage/sqlite/state-store.js";
import { SqliteAdmissionError } from "../storage/sqlite/errors.js";
import { workspaceRetirementDirectoryName } from "../support/workspace-retirement-path.js";

const openApps: Array<{ close(): Promise<unknown> }> = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
});

function config(_pythonOrigin: string, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    corsOrigins: ["http://127.0.0.1:5173"],
    maxBodyBytes: 10 * 1024 * 1024,
    upstreamTimeoutMs: 30_000,
    nodeSessions: false,
    nodeSse: false,
    nodeFiles: false,
    nodePiManager: false,
    logLevel: "silent",
    ...overrides,
  };
}

const fakeKernels = {
  async execute(options: KernelExecuteOptions) {
    if (options.code === "write-output")
      await writeFile(join(options.cwd, "cell-output.csv"), "value\n42\n", "utf8");
    if (options.code === "kernel-error")
      return {
        ok: false,
        stdout: "before failure\n",
        stderr: "",
        result: null,
        error: "cell failed",
        interrupted: false,
        mime: {},
      };
    if (options.code === "kernel-interrupted")
      return {
        ok: false,
        stdout: "partial\n",
        stderr: "",
        result: null,
        error: "KeyboardInterrupt",
        interrupted: true,
        mime: {},
      };
    if (options.code === "stream-output" && options.onEvent) {
      options.onEvent({ type: "stream", stream: "stdout", text: "first\n" });
      options.onEvent({ type: "stream", stream: "stdout", text: "second\n" });
    }
    if (options.code === "rich-output") {
      return {
        ok: true,
        stdout: "",
        stderr: "",
        result: "figure",
        error: null,
        interrupted: false,
        mime: {},
        outputs: [
          { output_type: "display_data", data: { "text/plain": "shown" } },
          {
            output_type: "execute_result",
            data: { "image/png": "encoded-image", "text/plain": "figure" },
          },
        ],
      };
    }
    const streaming = options.code === "stream-output";
    return {
      ok: true,
      stdout: streaming ? "first\nsecond\n" : "",
      stderr: "",
      result: "42",
      error: null,
      interrupted: false,
      mime: streaming ? { "application/json": "42" } : {},
      isolated: true,
    };
  },
  async shutdownAll() {},
} as unknown as NodeKernelManager;

function kernelModules() {
  // This fake does not start an OS sandbox; characterize native gateway evidence.
  vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host");
  return { ...createServerModules(config("http://127.0.0.1:1")), kernels: fakeKernels };
}

describe("Node control plane", () => {
  it("allows composer skill discovery through the global API boundary without opening a session", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-composer-app-"));
    vi.stubEnv("PI_SCIENCE_HOME", join(root, "state"));
    const cwd = join(root, "workspace");
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1", { nodeSessions: true, nodePiManager: true }));
    openApps.push(app);
    try {
      const response = await app.inject({
        method: "GET",
        url: `/api/composer/commands?${new URLSearchParams({ cwd })}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["x-pi-science-runtime"]).toBe("node-control-plane");
      expect(response.json().commands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "skill:literature-review", source: "skill" }),
        ]),
      );
      expect(
        (await app.inject({ method: "GET", url: "/api/health" })).json().active_agent_workers,
      ).toBe(0);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exposes liveness and readiness separately", async () => {
    const app = buildApp(config("http://127.0.0.1:1"));
    openApps.push(app);
    expect((await app.inject({ method: "GET", url: "/internal/live" })).statusCode).toBe(200);
    const ready = await app.inject({ method: "GET", url: "/internal/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ status: "ready", control_plane: "node" });
  });

  it("becomes unready if the SQLite worker exits after startup", async () => {
    const stateStore = new InMemorySqliteStateStore();
    const modules = createServerModules(config("http://127.0.0.1:1"), {
      sqliteEnabled: true,
      stateStore,
    });
    const app = buildApp(config("http://127.0.0.1:1"), modules);
    openApps.push(app);

    expect((await app.inject({ method: "GET", url: "/internal/ready" })).statusCode).toBe(200);
    await stateStore.crashForTest();
    await vi.waitFor(() => expect(stateStore.diagnostics().status).toBe("failed"));

    const response = await app.inject({ method: "GET", url: "/internal/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: "not_ready", sqlite: { status: "failed" } });
  });

  it("becomes unready if the SQLite disk reader exits and recovers after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-reader-app-"));
    const stateStore = new SqliteStateStore({
      path: join(root, "state.sqlite"),
      separateReader: true,
    });
    const settings = config("http://127.0.0.1:1");
    const app = buildApp(
      settings,
      createServerModules(settings, { sqliteEnabled: true, stateStore }),
    );
    const ready = () => app.inject({ method: "GET", url: "/internal/ready" });
    try {
      expect((await ready()).statusCode).toBe(200);
      await stateStore.crashForTest("reader");
      const response = await ready();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ status: "not_ready", sqlite: { status: "failed" } });
      await expect(stateStore.start()).rejects.toThrow(/worker exited/i);

      await stateStore.close();
      await stateStore.start();
      expect((await ready()).statusCode).toBe(200);
      expect(await stateStore.get("PRAGMA query_only")).toEqual({ query_only: 1 });
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses only SQLite for projects, application settings, and environment bindings", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-application-state-")));
    const home = join(root, "home");
    const workspaces = join(root, "workspaces");
    const cwd = join(workspaces, "original");
    const oldProject = join(cwd, ".pi-science", "project.json");
    const oldBinding = join(cwd, ".pi-science", "environment.json");
    const oldConfig = join(home, "config.json");
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    await mkdir(home);
    await writeFile(oldProject, '{"id":"legacy-project"}');
    await writeFile(oldBinding, '{"revision_id":"obsolete"}');
    await writeFile(
      oldConfig,
      '{"approval_preferences":{"defaultMode":"auto"},"web_access":{"provider":"exa"}}',
    );
    vi.stubEnv("PI_SCIENCE_HOME", home);
    vi.stubEnv("PI_SCIENCE_WORKSPACES", workspaces);
    vi.stubEnv("HOME", root);
    const configuration = config("http://127.0.0.1:1", { nodeProject: false });
    const start = () => {
      const modules = createServerModules(configuration, { sqliteEnabled: true });
      return { app: buildApp(configuration, modules), modules };
    };
    let { app, modules } = start();
    try {
      const settingsUrl = "/api/settings/approval";
      expect((await app.inject(settingsUrl)).json()).toEqual({ defaultMode: "ask" });
      const auditUrl = "/api/settings/egress-audit";
      expect((await app.inject(auditUrl)).json()).toEqual({ enabled: true });
      const webUrl = "/api/settings/web-access";
      const credential = "synthetic-web-credential";
      const updates = await Promise.all([
        app.inject({ method: "PUT", url: settingsUrl, payload: { defaultMode: "auto" } }),
        app.inject({ method: "PUT", url: auditUrl, payload: { enabled: false } }),
        app.inject({
          method: "PUT",
          url: webUrl,
          payload: { fetch_enabled: false, api_keys: { exa: credential } },
        }),
      ]);
      for (const update of updates) expect(update.statusCode, update.body).toBe(200);
      const saved = await modules.stateStore.get<{ payload_json: string }>(
        "SELECT payload_json FROM settings WHERE key = 'application'",
      );
      expect(saved?.payload_json).not.toContain(credential);
      expect(JSON.parse(saved!.payload_json)).toMatchObject({
        approval_preferences: { defaultMode: "auto" },
        egress_audit: false,
        web_access: { fetch_enabled: false, credential_refs: { exa: expect.any(String) } },
      });
      const opened = await app.inject({
        method: "POST",
        url: "/api/workspaces/open",
        payload: { path: cwd },
      });
      expect(opened.statusCode, opened.body).toBe(200);
      const projectId = opened.json().project_id as string;
      expect(projectId).toMatch(/^project_/);
      expect(await readFile(oldProject, "utf8")).toBe('{"id":"legacy-project"}');
      expect(await modules.environments.binding(cwd)).toBeNull();

      const alias = join(root, "workspace-alias");
      await symlink(cwd, alias, "junction");
      const pin = (action: "pin" | "unpin") =>
        app.inject({
          method: "POST",
          url: `/api/workspaces/${action}`,
          payload: { path: alias },
        });
      expect((await pin("pin")).statusCode).toBe(200);
      expect((await app.inject("/api/workspaces/pinned")).json()).toEqual({ paths: [cwd] });
      expect((await pin("unpin")).statusCode).toBe(200);
      expect((await app.inject("/api/workspaces/pinned")).json()).toEqual({ paths: [] });

      const revision = await modules.environmentRepository.upsert({
        revision_id: "revision-production",
        environment_id: "env-production",
        name: "production",
        display_name: "Production",
        language: "python",
        status: "ready",
        prefix: join(home, "micromamba", "envs", "revision-production"),
        packages: [],
        platform: "linux-64",
        created_at: new Date().toISOString(),
      });
      await modules.environmentRepository.bind(cwd, revision);
      expect(await readFile(oldBinding, "utf8")).toBe('{"revision_id":"obsolete"}');
      await modules.environmentRepository.updateStatus(revision.revision_id, "archived");
      await expect(modules.environments.deleteRevision(revision.revision_id)).rejects.toMatchObject(
        {
          code: "environment_not_deletable",
        },
      );

      const renamed = join(workspaces, "managed-rename");
      const renameResponse = await app.inject({
        method: "POST",
        url: "/api/workspaces/rename",
        payload: { path: cwd, name: "managed-rename" },
      });
      expect(renameResponse.statusCode, renameResponse.body).toBe(200);
      expect(renameResponse.json()).toMatchObject({
        project_id: projectId,
        name: "managed-rename",
      });
      expect(await modules.environments.binding(renamed)).toMatchObject({
        revision_id: revision.revision_id,
      });

      const moved = join(root, "external-move");
      await rename(renamed, moved);
      const rebind = await app.inject({
        method: "POST",
        url: "/api/workspaces/rebind",
        payload: { project_id: projectId, source: renamed, destination: moved },
      });
      expect(rebind.statusCode, rebind.body).toBe(200);
      expect(rebind.json()).toMatchObject({ project_id: projectId });
      expect(await modules.environments.binding(renamed)).toBeNull();
      expect(await modules.environments.binding(moved)).toMatchObject({
        revision_id: revision.revision_id,
      });

      const copied = join(root, "elsewhere", "external-move");
      await mkdir(join(copied, ".pi-science"), { recursive: true });
      await writeFile(join(copied, ".pi-science", "project.json"), '{"id":"legacy-project"}');
      const openedCopy = await app.inject({
        method: "POST",
        url: "/api/workspaces/open",
        payload: { path: copied },
      });
      expect(openedCopy.statusCode).toBe(200);
      expect(openedCopy.json().project_id).not.toBe(projectId);

      await app.close();
      ({ app, modules } = start());
      expect((await app.inject(settingsUrl)).json()).toEqual({ defaultMode: "auto" });
      expect((await app.inject(auditUrl)).json()).toEqual({ enabled: false });
      expect((await app.inject(webUrl)).json()).toMatchObject({
        web_access: { fetch_enabled: false, api_keys: { exa: true } },
      });
      expect(await modules.environments.binding(moved)).toMatchObject({
        revision_id: revision.revision_id,
      });
      expect(await modules.stateStore.all("PRAGMA foreign_key_check")).toEqual([]);
      expect(await readFile(oldConfig, "utf8")).toBe(
        '{"approval_preferences":{"defaultMode":"auto"},"web_access":{"provider":"exa"}}',
      );
      await expect(readFile(join(home, "registered-workspaces.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(join(moved, ".pi-science", "project.json"), "utf8")).toBe(
        '{"id":"legacy-project"}',
      );
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["rename-ack-lost", "rebind-ack-lost", "rejected-rollback", "rejected-compensation"])(
    "reconciles workspace moves with SQLite history (%s)",
    async (fault) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-move-recovery-")));
      const source = join(root, "source");
      const destination = join(root, "destination");
      vi.stubEnv("PI_SCIENCE_HOME", join(root, "state"));
      vi.stubEnv("PI_SCIENCE_WORKSPACES", root);
      await mkdir(source);
      const configuration = config("http://127.0.0.1:1", { nodeProject: false });
      const modules = createServerModules(configuration, { sqliteEnabled: true });
      // This fault matrix needs the real disk writer and routes. Built-in MCP
      // installation has separate coverage and must not consume Avvio's startup budget.
      vi.spyOn(modules.mcp, "ensureBuiltins").mockResolvedValue(undefined);
      const app = buildApp(configuration, modules);
      try {
        const opened = await app.inject({
          method: "POST",
          url: "/api/workspaces/open",
          payload: { path: source },
        });
        expect(opened.statusCode, opened.body).toBe(200);
        const projectId = opened.json().project_id as string;
        const workspaceMetadata = workspaceStateRoot(source);
        await mkdir(workspaceMetadata, { recursive: true });
        await writeFile(join(workspaceMetadata, "fixture.txt"), "metadata");
        await modules.stateStore.run(
          "INSERT INTO core_sessions VALUES (?, 's', NULL, 1, 1, 1, 1, '{}')",
          [source],
        );
        await modules.events.publish(source, "s", { type: "fixture", text: "before move" });
        const ackLost = fault === "rename-ack-lost" || fault === "rebind-ack-lost";
        const move = modules.workspaces.moveCanonicalLocation.bind(modules.workspaces);
        const injected = vi
          .spyOn(modules.workspaces, "moveCanonicalLocation")
          .mockImplementationOnce(async (...args) => {
            if (ackLost) await move(...args);
            if (fault === "rejected-compensation") {
              await mkdir(source);
              await writeFile(join(source, "blocks-directory-rollback"), "other files");
            }
            throw new Error(
              ackLost
                ? "simulated missing commit acknowledgment"
                : "simulated rejected database move",
            );
          });
        if (fault === "rebind-ack-lost") await rename(source, destination);
        const response = await app.inject(
          fault === "rebind-ack-lost"
            ? {
                method: "POST",
                url: "/api/workspaces/rebind",
                payload: { project_id: projectId, source, destination },
              }
            : {
                method: "POST",
                url: "/api/workspaces/rename",
                payload: { path: source, name: "destination" },
              },
        );
        expect(injected).toHaveBeenCalledOnce();
        if (ackLost) {
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json()).toMatchObject({ project_id: projectId, path: destination });
          expect(await readFile(join(workspaceStateRoot(destination), "fixture.txt"), "utf8")).toBe(
            "metadata",
          );
        } else if (fault === "rejected-compensation") {
          expect(response.statusCode, response.body).toBe(503);
          expect(response.body).toContain("filesystem rollback failed");
          expect((await stat(destination)).isDirectory()).toBe(true);
        } else {
          expect(response.statusCode, response.body).toBe(500);
          await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await readFile(join(workspaceMetadata, "fixture.txt"), "utf8")).toBe("metadata");
        }
        const registered = ackLost ? destination : source;
        expect(await modules.workspaces.getByPath(registered)).toMatchObject({
          project_id: projectId,
        });
        expect(await modules.stateStore.all("SELECT workspace_path FROM core_sessions")).toEqual([
          { workspace_path: registered },
        ]);
        expect(await modules.stateStore.all("SELECT workspace_path FROM session_events")).toEqual([
          { workspace_path: registered },
        ]);
        expect(await modules.stateStore.all("PRAGMA foreign_key_check")).toEqual([]);
      } finally {
        await app.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.each(["rejected", "ack-lost"])(
    "fences a deleted workspace path until its SQLite retirement can be retried (%s)",
    async (fault) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-retire-recovery-")));
      const source = join(root, "workspace");
      vi.stubEnv("PI_SCIENCE_HOME", join(root, "state"));
      vi.stubEnv("PI_SCIENCE_WORKSPACES", root);
      await mkdir(source);
      await writeFile(join(source, "old.txt"), "old files");
      await mkdir(join(source, ".pi-science"), { recursive: true });
      await mkdir(join(source, "nested", ".pi-science"), { recursive: true });
      const settings = config("http://127.0.0.1:1", {
        nodeProject: false,
        nodeSessions: true,
        nodePiManager: true,
      });
      const start = () => {
        const modules = createServerModules(settings, { sqliteEnabled: true });
        vi.spyOn(modules.mcp, "ensureBuiltins").mockResolvedValue(undefined);
        const app = buildApp(settings, modules);
        return { app, modules };
      };
      let { app, modules } = start();
      const openWorkspace = () =>
        app.inject({ method: "POST", url: "/api/workspaces/open", payload: { path: source } });
      const deleteWorkspace = () =>
        app.inject({ method: "DELETE", url: "/api/workspaces/delete", payload: { path: source } });
      const createWorkspace = () =>
        app.inject({ method: "POST", url: "/api/workspaces", payload: { name: "workspace" } });
      try {
        const opened = await openWorkspace();
        expect(opened.statusCode, opened.body).toBe(200);
        const oldProject = opened.json().project_id;
        await modules.stateStore.core(source, {
          action: "create",
          sessionId: "old-session",
          ownership: { purpose: "conversation" },
        });
        await modules.events.publish(source, "old-session", { type: "fixture", text: "old event" });
        await mkdir(workspaceStateRoot(source), { recursive: true });
        await writeFile(join(workspaceStateRoot(source), "old.txt"), "old metadata");

        const retire = modules.workspaces.retireLocation.bind(modules.workspaces);
        vi.spyOn(modules.workspaces, "retireLocation").mockImplementationOnce(async (...args) => {
          await expect(stat(source)).rejects.toMatchObject({ code: "ENOENT" });
          if (fault === "ack-lost") await retire(...args);
          throw new SqliteAdmissionError("SQLITE_OVERLOADED");
        });
        const failed = await deleteWorkspace();
        expect(failed.statusCode, failed.body).toBe(503);
        const retirement = await modules.workspaces.getRetirement(source);
        expect(retirement).toMatchObject({ retired: fault === "ack-lost" ? 1 : 0 });
        const stagedName = workspaceRetirementDirectoryName(retirement!.token);
        const staged = join(root, stagedName);
        const create = await createWorkspace();
        expect(create.statusCode, create.body).toBe(409);
        await expect(stat(source)).rejects.toMatchObject({ code: "ENOENT" });
        await app.close();
        ({ app, modules } = start());

        const stagedChild = join(staged, "nested");
        const stagedAlias = join(root, "staging-alias");
        await symlink(stagedChild, stagedAlias, process.platform === "win32" ? "junction" : "dir");
        const forbidden = "Workspace deletion staging is reserved";
        for (const path of [staged, stagedChild, stagedAlias]) {
          const openedStaging = await app.inject({
            method: "POST",
            url: "/api/workspaces/open",
            payload: { path },
          });
          expect(openedStaging.statusCode, openedStaging.body).toBe(403);
          expect(openedStaging.body).toContain(forbidden);
          const session = await app.inject({
            method: "POST",
            url: "/api/sessions",
            payload: { cwd: path, config: { model: "openai/gpt-4.1-mini" } },
          });
          expect(session.statusCode, session.body).toBe(403);
          expect(session.body).toContain(forbidden);
        }
        const rebound = await app.inject({
          method: "POST",
          url: "/api/workspaces/rebind",
          payload: { project_id: oldProject, source, destination: stagedAlias },
        });
        expect(rebound.statusCode, rebound.body).toBe(fault === "rejected" ? 403 : 404);
        if (fault === "rejected") expect(rebound.body).toContain(forbidden);
        expect(await modules.workspaces.getByPath(staged)).toBeNull();
        expect(await modules.workspaces.getByPath(stagedChild)).toBeNull();

        // A replacement created outside the catalog is fenced too, but delete
        // retry only cleans up the staged original directory.
        await mkdir(join(source, ".pi-science"), { recursive: true });
        const replacement = join(source, ".pi-science", "replacement.txt");
        await writeFile(replacement, "new files");
        const blocked = await openWorkspace();
        expect(blocked.statusCode, blocked.body).toBe(409);
        const listed = await app.inject(`/api/sessions?cwd=${encodeURIComponent(source)}`);
        expect(listed.statusCode, listed.body).toBe(403);
        if (fault === "rejected") await rm(source, { recursive: true });
        const deleted = await deleteWorkspace();
        expect(deleted.statusCode, deleted.body).toBe(200);
        await expect(stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
        const createdStaging = await app.inject({
          method: "POST",
          url: "/api/workspaces",
          payload: { name: stagedName },
        });
        expect(createdStaging.statusCode, createdStaging.body).toBe(403);
        expect(createdStaging.body).toContain(forbidden);
        if (fault === "ack-lost") expect(await readFile(replacement, "utf8")).toBe("new files");
        await expect(stat(workspaceStateRoot(source))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await modules.workspaces.getRetirement(source)).toBeNull();

        const reopened = await (fault === "rejected" ? createWorkspace() : openWorkspace());
        expect(reopened.statusCode, reopened.body).toBe(200);
        expect(reopened.json().project_id).not.toBe(oldProject);
        const sessions = await app.inject(`/api/sessions?cwd=${encodeURIComponent(source)}`);
        expect(sessions.json()).toEqual([]);
        expect(await modules.stateStore.all("SELECT workspace_path FROM core_sessions")).toEqual([
          { workspace_path: expect.stringContaining("retired-workspaces") },
        ]);
        expect(await modules.stateStore.all("SELECT workspace_path FROM session_events")).toEqual([
          { workspace_path: expect.stringContaining("retired-workspaces") },
        ]);
        expect(await modules.stateStore.all("PRAGMA foreign_key_check")).toEqual([]);
      } finally {
        await app.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("recovers real HTTP sessions, SSE replay, and Worker inbox from an online SQLite backup", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-core-sqlite-app-")));
    const cwd = join(root, "workspace");
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    const sourceHome = join(root, "state");
    const restoredHome = join(root, "restored");
    const bundle = join(root, "backup");
    vi.stubEnv("PI_SCIENCE_HOME", sourceHome);
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host");
    const settings = config("http://127.0.0.1:1", {
      nodeSessions: true,
      nodeSse: true,
      nodePiManager: true,
      nodeProject: false,
      nodeCatalog: false,
    });
    const start = (home: string) => {
      const modules = createServerModules(settings, {
        sqliteEnabled: true,
        stateStore: new SqliteStateStore({
          path: join(home, "state.sqlite"),
          separateReader: true,
        }),
      });
      const app = buildApp(settings, modules);
      openApps.push(app);
      return { app, modules };
    };
    const first = start(sourceHome);
    const query = `?cwd=${encodeURIComponent(cwd)}`;
    try {
      const origin = await first.app.listen({ port: 0, host: "127.0.0.1" });
      const savedWeb = await first.app.inject({
        method: "PUT",
        url: "/api/settings/web-access",
        payload: { api_keys: { exa: "synthetic-recovery-credential" } },
      });
      expect(savedWeb.statusCode, savedWeb.body).toBe(200);
      const createSession = (server: string) =>
        fetch(server + "/api/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cwd,
            idempotencyKey: "acceptance-create-key",
            config: { model: "openai/gpt-4.1-mini", skills: [], extensions: [] },
          }),
        });
      const created = (await Promise.all([createSession(origin), createSession(origin)])).sort(
        (left, right) => left.status - right.status,
      );
      const [createReplay, createFirst] = await Promise.all(
        created.map(async (response) => ({
          status: response.status,
          body: (await response.json()) as { id: string },
        })),
      );
      expect(createReplay?.status, JSON.stringify(createReplay?.body)).toBe(200);
      expect(createFirst?.status, JSON.stringify(createFirst?.body)).toBe(201);
      const { id } = createFirst!.body;
      expect(createReplay?.body.id).toBe(id);
      expect(
        await first.modules.stateStore.all("SELECT session_id FROM session_create_receipts"),
      ).toEqual([{ session_id: id }]);
      await expect(stat(join(cwd, ".pi-science", "session-creates.jsonl"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await first.modules.sessionRepository.findSession(cwd, id)).toEqual({
        kind: "sqlite",
        id,
      });
      expect(await first.modules.sessionRegistry.get(cwd, id)).toMatchObject({
        state: "active",
        target: id,
      });
      const cloned = await first.app.inject({
        method: "POST",
        url: `/api/sessions/${id}/fork${query}`,
      });
      expect(cloned.statusCode, cloned.body).toBe(200);
      const cloneId = cloned.json().id as string;
      expect(await first.modules.sessionRegistry.get(cwd, cloneId)).toMatchObject({
        state: "active",
        purpose: "conversation",
        parentSessionId: id,
      });
      await expect(stat(sessionFixturePath(cwd, id))).rejects.toMatchObject({ code: "ENOENT" });
      const receipt = { client_message_id: "sqlite-steer", delivery_attempt_id: "sqlite-attempt" };
      const steered = await first.modules.sessions.command(id, cwd, "steer", {
        message: "save for later",
        ...receipt,
      });
      expect(steered, JSON.stringify(steered)).toMatchObject({ success: true });
      await first.modules.events.publish(cwd, id, { type: "fixture", text: "recovery-anchor" });
      const cursor = await first.modules.events.latestCursor(cwd, id);
      expect(cursor).toEqual(expect.any(String));
      await first.modules.events.publish(cwd, id, {
        type: "fixture",
        text: "replayed-from-backup",
      });
      // The Core transaction is durable while Worker approval, lane and attach are still pending.
      const reservedId = randomUUID();
      const pendingKey = "backup-during-core-reservation";
      const pendingKeyHash = createHash("sha256").update(pendingKey).digest("hex");
      await first.modules.stateStore.core(cwd, {
        action: "create",
        sessionId: reservedId,
        ownership: { purpose: "conversation" },
        creationReceipt: {
          keyHash: pendingKeyHash,
          initialization: {
            config: { model: "openai/gpt-4.1-mini", skills: [], extensions: [] },
            approval: { mode: "auto" },
          },
        },
      });
      expect(await first.modules.sessionRepository.findSession(cwd, reservedId)).toBeNull();
      expect(await first.modules.sessionRepository.list(cwd)).not.toContainEqual(
        expect.objectContaining({ id: reservedId }),
      );
      const legacyId = randomUUID();
      await first.modules.stateStore.core(cwd, {
        action: "create",
        sessionId: legacyId,
        ownership: { purpose: "conversation" },
      });
      await first.modules.stateStore.run(
        "INSERT INTO session_create_receipts (workspace_path, key_sha256, session_id, expires_at) VALUES (?, ?, ?, ?)",
        [
          cwd,
          createHash("sha256").update("legacy-create-key").digest("hex"),
          legacyId,
          Date.now() + 60_000,
        ],
      );
      const backupStarted = performance.now();
      const manifest = await backupState(sourceHome, bundle);
      const backupMs = Math.round(performance.now() - backupStarted);
      expect(await verifyStateBackup(bundle)).toEqual(manifest);
      await first.modules.events.publish(cwd, id, { type: "fixture", text: "after-backup" });
      const laterCursor = await first.modules.events.latestCursor(cwd, id);
      expect(laterCursor).toEqual(expect.any(String));
      await first.app.close();

      const restoreStarted = performance.now();
      await restoreStateBackup(bundle, restoredHome);
      // App state contains the reference. The independent credentials file is restored separately.
      await expect(stat(join(bundle, "credentials.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await copyFile(join(sourceHome, "credentials.json"), join(restoredHome, "credentials.json"));
      vi.stubEnv("PI_SCIENCE_HOME", restoredHome);
      const second = start(restoredHome);
      const restoredOrigin = await second.app.listen({ port: 0, host: "127.0.0.1" });
      const readiness = await fetch(restoredOrigin + "/internal/ready");
      expect(readiness.status).toBe(200);
      await readiness.json();
      expect(await second.modules.sessionRepository.findSession(cwd, reservedId)).toBeNull();
      const resumePending = () =>
        second.app.inject({
          method: "POST",
          url: "/api/sessions",
          payload: {
            cwd,
            idempotencyKey: pendingKey,
            config: { model: "openai/not-the-reserved-model" },
            initialApproval: { mode: "ask" },
          },
        });
      const run = second.modules.stateStore.run.bind(second.modules.stateStore);
      let notifyPublishing!: () => void;
      let rejectPublication!: () => void;
      const publishing = new Promise<void>((resolve) => (notifyPublishing = resolve));
      const publicationGate = new Promise<void>((resolve) => (rejectPublication = resolve));
      const completion = vi
        .spyOn(second.modules.stateStore, "run")
        .mockImplementation(async (sql, ...args) => {
          if (sql.startsWith("UPDATE session_create_receipts SET initialized_at")) {
            notifyPublishing();
            await publicationGate;
            throw new Error("injected publication failure");
          }
          return run(sql, ...args);
        });
      const listSessions = () => second.app.inject(`/api/sessions${query}`);
      const setTitle = () =>
        second.app.inject({
          method: "PUT",
          url: `/api/sessions/${reservedId}/title${query}`,
          payload: { title: "Recovered title" },
        });
      const readCursor = () =>
        second.app.inject(`/api/sessions/${reservedId}/events/cursor${query}`);
      const expectHidden = async () => {
        const listed = await listSessions();
        expect(listed.statusCode, listed.body).toBe(200);
        expect(listed.json()).not.toContainEqual(expect.objectContaining({ id: reservedId }));
        const title = await setTitle();
        expect(title.statusCode, title.body).toBe(404);
        expect((await readCursor()).statusCode).toBe(404);
      };
      const initializing = resumePending();
      try {
        await Promise.race([
          publishing,
          initializing.then((response) => {
            throw new Error(`Session initialization returned before publication: ${response.body}`);
          }),
        ]);
        await expectHidden();
        rejectPublication();
        expect((await initializing).statusCode).toBe(500);
        expect(await second.modules.sessionRepository.findSession(cwd, reservedId)).toBeNull();
        await expectHidden();
      } finally {
        rejectPublication();
        await initializing;
        completion.mockRestore();
      }
      const recoveredPending = await resumePending();
      expect(recoveredPending.statusCode, recoveredPending.body).toBe(200);
      expect(recoveredPending.json()).toMatchObject({ id: reservedId });
      expect((await setTitle()).statusCode).toBe(200);
      expect((await readCursor()).statusCode).toBe(200);
      expect((await listSessions()).json()).toContainEqual(
        expect.objectContaining({ id: reservedId, name: "Recovered title" }),
      );
      expect(await readSessionApproval(cwd, reservedId)).toMatchObject({ mode: "auto" });
      expect(await second.modules.sessionRepository.configuration(cwd, reservedId)).toMatchObject({
        model: { provider: "openai", modelId: "gpt-4.1-mini" },
      });
      expect((await resumePending()).json()).toMatchObject({ id: reservedId });
      expect(
        await second.modules.stateStore.all(
          "SELECT session_id, initialized_at FROM session_create_receipts WHERE key_sha256 = ?",
          [pendingKeyHash],
        ),
      ).toEqual([{ session_id: reservedId, initialized_at: expect.any(Number) }]);
      const legacyReplay = await second.app.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { cwd, idempotencyKey: "legacy-create-key" },
      });
      expect(legacyReplay.statusCode).toBe(409);
      expect(legacyReplay.json()).toMatchObject({ code: "session_create_incomplete" });
      expect(await second.modules.sessionRepository.findSession(cwd, legacyId)).toEqual({
        kind: "sqlite",
        id: legacyId,
      });
      expect(
        await second.modules.stateStore.all("SELECT session_id FROM core_sessions"),
      ).toHaveLength(4);
      const adopted = await createSession(restoredOrigin);
      expect(adopted.status).toBe(200);
      expect(await adopted.json()).toMatchObject({ id, cwd });
      expect((await second.app.inject("/api/settings/web-access")).json()).toMatchObject({
        web_access: { api_keys: { exa: true } },
      });
      const readReplay = async (after: string, marker: string) => {
        const sse = await fetch(restoredOrigin + `/api/sessions/${id}/events${query}`, {
          headers: { "Last-Event-ID": after },
          signal: AbortSignal.timeout(7_000),
        });
        expect(sse.headers.get("content-type")).toContain("text/event-stream");
        const stream = sse.body!.getReader();
        const decoder = new TextDecoder();
        let replay = "";
        try {
          while (!replay.includes(marker)) {
            const { done, value } = await stream.read();
            if (done) break;
            replay += decoder.decode(value, { stream: true });
          }
          return replay;
        } finally {
          await stream.cancel();
        }
      };
      const replay = await readReplay(cursor!, "replayed-from-backup");
      expect(replay).toContain("replayed-from-backup");
      expect(replay).not.toContain("recovery-anchor");
      expect(await readReplay(laterCursor!, "cursor_missing")).toContain("event: stream.gap");
      expect(
        await second.modules.stateStore.get(
          "SELECT 1 FROM session_events WHERE data LIKE '%after-backup%'",
        ),
      ).toBeNull();
      expect(
        (await second.app.inject({ method: "GET", url: "/api/sessions" + query })).json(),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id }),
          expect.objectContaining({ id: cloneId }),
        ]),
      );
      for (const resumeId of [cloneId, id]) {
        const resumed = await second.modules.sessions.resume(resumeId, cwd);
        expect(resumed, JSON.stringify(resumed)).toMatchObject({ success: true });
      }
      expect(
        await second.modules.sessions.checkLiveDelivery(id, cwd, { mode: "steer", ...receipt }),
      ).toMatchObject({ success: true, data: { accepted: true } });
      expect(
        await second.modules.sessions.checkLiveDelivery(id, cwd, {
          mode: "steer",
          ...receipt,
          delivery_attempt_id: "wrong-attempt",
        }),
      ).toMatchObject({ success: true, data: { accepted: false } });
      if (process.env.PI_SCIENCE_ACCEPTANCE_REPORT === "1") {
        console.info(
          JSON.stringify({
            backupMs,
            snapshotBytes: manifest.bytes,
            restoreToRecoveredWorkerMs: Math.round(performance.now() - restoreStarted),
          }),
        );
      }
      expect(await second.modules.stateStore.all("PRAGMA foreign_key_check")).toEqual([]);
      const deleted = await second.app.inject({
        method: "DELETE",
        url: `/api/sessions/${id}${query}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(await second.modules.sessionRegistry.get(cwd, id)).toMatchObject({ state: "deleted" });
      expect(
        await second.modules.stateStore.get("SELECT 1 FROM core_sessions WHERE session_id = ?", [
          id,
        ]),
      ).toBeNull();
      expect(await second.modules.sessionRepository.findSession(cwd, id)).toBeNull();
    } finally {
      await Promise.all(openApps.splice(0).map((app) => app.close()));
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("owns health without a Python scientific worker", async () => {
    const settings = config("http://127.0.0.1:1");
    const modules = createServerModules(settings);
    const discovery = vi.spyOn(modules.kernels, "status").mockImplementation(() => {
      throw new Error("Health must not probe interpreters");
    });
    const app = buildApp(settings, modules);
    openApps.push(app);
    const response = await app.inject({ method: "GET", url: "/api/health" });
    expect(discovery).not.toHaveBeenCalled();
    discovery.mockRestore();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ok",
      service: "pi-science-server",
      control_plane: "node",
      active_agent_workers: 0,
      active_kernels: 0,
    });
  });

  it("does not expose the removed literature HTTP endpoints", async () => {
    const app = buildApp(config("http://127.0.0.1:1"));
    openApps.push(app);
    for (const route of ["/api/literature/search", "/api/literature/approve"]) {
      const response = await app.inject({ method: "POST", url: route, payload: {} });
      expect(response.statusCode).toBe(404);
    }
  });

  it("gates memory on nodeProject and the catalog on nodeCatalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-feature-gates-"));
    vi.stubEnv("PI_SCIENCE_HOME", join(root, "state"));
    const cwd = join(root, "workspace");
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    // Each flag owns its own routes: a disabled catalog must not remove the
    // memory surface, and a disabled project surface must not keep
    // it open just because the catalog is on.
    const gates = async (overrides: Partial<ServerConfig>) => {
      const app = buildApp(config("http://127.0.0.1:1", overrides));
      openApps.push(app);
      try {
        const project = await app.inject({
          method: "GET",
          url: `/api/memory/summary?${new URLSearchParams({ cwd })}`,
        });
        const catalog = await app.inject({
          method: "GET",
          url: `/api/skills?${new URLSearchParams({ cwd })}`,
        });
        return { project: project.statusCode, catalog: catalog.statusCode };
      } finally {
        await app.close();
      }
    };
    try {
      expect(await gates({ nodeProject: true, nodeCatalog: true })).toEqual({
        project: 200,
        catalog: 200,
      });
      expect(await gates({ nodeProject: true, nodeCatalog: false })).toEqual({
        project: 200,
        catalog: 404,
      });
      expect(await gates({ nodeProject: false, nodeCatalog: true })).toEqual({
        project: 404,
        catalog: 200,
      });
      expect(await gates({ nodeProject: false, nodeCatalog: false })).toEqual({
        project: 404,
        catalog: 404,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("protects the control-plane API when a per-launch token is configured", async () => {
    const app = buildApp(
      config("http://127.0.0.1:1", {
        internalToken: "test-control-token",
        requireInternalToken: true,
      }),
    );
    openApps.push(app);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/settings/network",
          payload: { profile: "analysis", domain: "example.org", decision: "allow" },
        })
      ).statusCode,
    ).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/health",
          headers: { "x-pi-science-internal-token": "test-control-token" },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/health",
          headers: { cookie: "pi-science-internal=test-control-token" },
        })
      ).statusCode,
    ).toBe(200);
    expect((await app.inject({ method: "OPTIONS", url: "/api/health" })).statusCode).not.toBe(401);
  });

  it("rate-limits diagnostics before reading model configuration while keeping health probes available", async () => {
    const app = buildApp(
      config("http://127.0.0.1:1", {
        internalToken: "diagnostics-token",
        requireInternalToken: true,
      }),
    );
    openApps.push(app);
    await app.ready();
    const read = vi
      .spyOn(ModelConfigService.prototype, "readSync")
      .mockReturnValue(modelConfigSnapshotSchema.parse({ revision: 7 }));
    const headers = { "x-pi-science-internal-token": "diagnostics-token" };
    try {
      expect((await app.inject({ method: "GET", url: "/internal/diagnostics" })).statusCode).toBe(
        401,
      );
      expect(read).not.toHaveBeenCalled();
      for (let index = 0; index < 30; index++) {
        const response = await app.inject({ method: "GET", url: "/internal/diagnostics", headers });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          model_resources: { revision: 7, provider_count: 0, model_count: 0 },
        });
      }
      const blocked = await app.inject({
        method: "GET",
        url: "/internal/diagnostics?retry=1",
        headers,
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      expect(read).toHaveBeenCalledTimes(30);
      const otherClient = await app.inject({
        method: "GET",
        url: "/internal/diagnostics",
        headers,
        remoteAddress: "127.0.0.2",
      });
      expect(otherClient.statusCode).toBe(200);
      expect(read).toHaveBeenCalledTimes(31);
      for (const url of ["/internal/live", "/internal/ready", "/api/health"]) {
        expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(200);
      }
    } finally {
      read.mockRestore();
    }
  });

  it("rate-limits job submission before arbitrary commands are launched", async () => {
    const app = buildApp(config("http://127.0.0.1:1"));
    openApps.push(app);

    const responses = [];
    for (let index = 0; index < 31; index += 1) {
      responses.push(
        await app.inject({
          method: "POST",
          url: "/api/jobs?cwd=.",
          payload: { command: [] },
        }),
      );
    }

    expect(responses.slice(0, 30).map((response) => response.statusCode)).toEqual(
      Array(30).fill(400),
    );
    const limited = responses[30]!;
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.json()).toEqual({
      error: { code: "rate_limited", message: expect.any(String) },
      request_id: expect.any(String),
    });
  });

  it("stays healthy without any upstream runtime", async () => {
    const app = buildApp(config("http://127.0.0.1:1"));
    openApps.push(app);
    const response = await app.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ok" });
  });

  it("serves kernel and notebook routes from the Node manager", async () => {
    const app = buildApp(config("http://127.0.0.1:1"));
    openApps.push(app);
    const status = await app.inject({ method: "GET", url: "/api/kernels/status" });
    expect(status.json()).toMatchObject({
      native: true,
      active_count: 0,
      interpreters: { python: expect.any(Boolean), r: expect.any(Boolean) },
    });
  });

  it("provisions the workspace environment before forwarding kernel execution", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-environment-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute?cwd=${encodeURIComponent(workspace)}`,
      payload: { language: "python", code: "1+1" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      isolated: true,
      execution_id: expect.stringMatching(/^exec_/),
    });
    const executions = await app.inject({
      method: "GET",
      url: `/api/executions?cwd=${encodeURIComponent(workspace)}`,
    });
    expect(executions.json().executions).toEqual([
      expect.objectContaining({
        execution_id: response.json().execution_id,
        kind: "kernel_cell",
        surface: "python",
        status: "succeeded",
        request: expect.objectContaining({ code: "1+1", notebook_id: "default" }),
      }),
    ]);
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it("returns and records rich kernel outputs", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-rich-output-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute?cwd=${encodeURIComponent(workspace)}`,
      payload: {
        language: "python",
        code: "rich-output",
        notebook_id: "rich-notebook",
        session_id: "session-rich",
      },
    });
    const execution = await app.inject({
      method: "GET",
      url: `/api/executions/${response.json().execution_id}?cwd=${encodeURIComponent(workspace)}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      outputs: [
        { output_type: "display_data", data: { "text/plain": "shown" } },
        { output_type: "execute_result", data: { "image/png": "encoded-image" } },
      ],
    });
    expect(execution.json()).toMatchObject({
      result: {
        outputs: [
          { output_type: "display_data", data: { "text/plain": "shown" } },
          { output_type: "execute_result", data: { "image/png": "encoded-image" } },
        ],
      },
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it("detects files written by a kernel cell as execution evidence", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-output-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute?cwd=${encodeURIComponent(workspace)}`,
      payload: {
        language: "r",
        code: "write-output",
        notebook_id: "analysis",
        session_id: "session-notebook",
      },
    });
    const executionId = response.json().execution_id;
    const execution = await app.inject({
      method: "GET",
      url: `/api/executions/${executionId}?cwd=${encodeURIComponent(workspace)}`,
    });

    expect(response.statusCode).toBe(200);
    expect(execution.json()).toMatchObject({
      kind: "kernel_cell",
      surface: "r",
      status: "succeeded",
      request: { notebook_id: "analysis", code: "write-output" },
      correlation: { session_id: "session-notebook" },
      files: { written: [{ path: "cell-output.csv", detection: "snapshot" }] },
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it("exposes artifact publication failures without hiding a successful kernel result", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-artifact-warning-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science", "artifacts.jsonl"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute?cwd=${encodeURIComponent(workspace)}`,
      payload: { language: "python", code: "write-output" },
    });
    const execution = await app.inject({
      method: "GET",
      url: `/api/executions/${response.json().execution_id}?cwd=${encodeURIComponent(workspace)}`,
    });

    expect(response.statusCode).toBe(200);
    const code =
      process.platform === "win32" ? expect.stringMatching(/^(EISDIR|EPERM|EACCES)$/) : "EISDIR";
    expect(response.json()).toMatchObject({
      ok: true,
      artifact_publish_errors: [{ path: "cell-output.csv", code }],
    });
    expect(execution.json()).toMatchObject({
      status: "succeeded",
      result: { artifact_publish_errors: response.json().artifact_publish_errors },
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it("records a kernel-level cell error as a failed execution", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-failure-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute?cwd=${encodeURIComponent(workspace)}`,
      payload: { language: "python", code: "kernel-error" },
    });
    const execution = await app.inject({
      method: "GET",
      url: `/api/executions/${response.json().execution_id}?cwd=${encodeURIComponent(workspace)}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: false, error: "cell failed" });
    expect(execution.json()).toMatchObject({
      status: "failed",
      result: { error: "cell failed", stdout_preview: "before failure\n" },
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it("records an intentional kernel interruption separately from failure", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-interrupted-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute?cwd=${encodeURIComponent(workspace)}`,
      payload: { language: "python", code: "kernel-interrupted" },
    });
    const execution = await app.inject({
      method: "GET",
      url: `/api/executions/${response.json().execution_id}?cwd=${encodeURIComponent(workspace)}`,
    });

    expect(response.json()).toMatchObject({
      ok: false,
      interrupted: true,
      error: "KeyboardInterrupt",
    });
    expect(execution.json()).toMatchObject({
      status: "interrupted",
      result: { error: "KeyboardInterrupt", stdout_preview: "partial\n" },
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it("forwards streaming kernel chunks and records the final result", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-kernel-stream-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const app = buildApp(config("http://127.0.0.1:1"), kernelModules());
    openApps.push(app);

    const response = await app.inject({
      method: "POST",
      url: `/api/kernels/execute-stream?cwd=${encodeURIComponent(workspace)}`,
      payload: {
        language: "python",
        code: "stream-output",
        notebook_id: "stream-test",
        session_id: "session-1",
      },
    });
    const events = response.body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const executionId = events.find((event) => event.type === "started").execution_id;
    const execution = await app.inject({
      method: "GET",
      url: `/api/executions/${executionId}?cwd=${encodeURIComponent(workspace)}`,
    });

    expect(response.headers["content-type"]).toContain("application/x-ndjson");
    expect(events.filter((event) => event.type === "stream").map((event) => event.text)).toEqual([
      "first\n",
      "second\n",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "result",
      ok: true,
      result: "42",
      execution_id: executionId,
    });
    expect(execution.json()).toMatchObject({
      status: "succeeded",
      result: { stdout_preview: "first\nsecond\n", mime: { "application/json": "42" } },
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  it.each(["execute", "execute-stream"])(
    "interrupts %s on disconnect and finalizes the persisted execution",
    async (endpoint) => {
      const root = await mkdtemp(join(tmpdir(), "pi-kernel-disconnect-"));
      const cwd = await realpath(root);
      await mkdir(join(cwd, ".pi-science"));
      vi.stubEnv("PI_SCIENCE_HOME", join(cwd, "state"));
      const modules = kernelModules();
      const fallback = new AbortController();
      let executionSignal: AbortSignal | undefined;
      const kernels = {
        ...fakeKernels,
        async execute(options: KernelExecuteOptions) {
          executionSignal = options.abortSignal;
          const signal = AbortSignal.any([fallback.signal, options.abortSignal!]);
          if (!signal.aborted) await once(signal, "abort");
          return fakeKernels.execute({ ...options, code: "kernel-interrupted" });
        },
      } as NodeKernelManager;
      const app = buildApp(config("http://127.0.0.1:1"), { ...modules, kernels });
      try {
        const origin = await app.listen({ host: "127.0.0.1", port: 0 });
        const client = httpRequest(
          `${origin}/api/kernels/${endpoint}?${new URLSearchParams({ cwd })}`,
          { method: "POST", headers: { "content-type": "application/json" } },
          (response) => response.resume(),
        );
        client.on("error", () => undefined);
        try {
          client.end(JSON.stringify({ language: "python", code: "pending cell" }));
          await vi.waitFor(() => expect(executionSignal).toBeDefined(), { timeout: 10_000 });
          const [running] = await modules.executions.list(cwd);
          expect(running).toMatchObject({ status: "running", kind: "kernel_cell" });
          client.destroy();
          await vi.waitFor(
            async () => {
              expect(executionSignal?.reason).toMatchObject({
                message: "Kernel client disconnected",
              });
              const [finished] = await modules.executions.list(cwd);
              expect(finished).toMatchObject({
                execution_id: running?.execution_id,
                status: "interrupted",
                result: { error: "KeyboardInterrupt", stdout_preview: "partial\n" },
              });
            },
            { timeout: 10_000 },
          );
        } finally {
          client.destroy();
          fallback.abort();
        }
      } finally {
        await app.close();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    30_000,
  );

  // App setup and execution-evidence I/O need the same 30 s budget as neighboring integration cases.
  // The asserted 1,000 ms kernel deadline remains independent of the test runner timeout.
  it.each(["execute", "execute-stream"])(
    "enforces the requested kernel time limit for %s independently of gateway grace",
    async (endpoint) => {
      const workspace = join(
        tmpdir(),
        `pi-kernel-budget-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      );
      await mkdir(join(workspace, ".pi-science"), { recursive: true });
      const execute = vi.spyOn(fakeKernels, "execute");
      try {
        const app = buildApp(
          config("http://127.0.0.1:1", { upstreamTimeoutMs: 600_000 }),
          kernelModules(),
        );
        openApps.push(app);
        const response = await app.inject({
          method: "POST",
          url: `/api/kernels/${endpoint}?cwd=${encodeURIComponent(workspace)}`,
          payload: { language: "python", code: "1+1", timeout_seconds: 1 },
        });
        expect(response.statusCode).toBe(200);
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 1000 }));
      } finally {
        execute.mockRestore();
        await rm(workspace, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("shuts down core sessions on close even when session routes are off", async () => {
    const modules = createServerModules(config("http://127.0.0.1:1", { nodePiManager: false }));
    const shutdownSpy = vi.spyOn(modules.sessions, "shutdownAll").mockResolvedValue(undefined);
    const app = buildApp(config("http://127.0.0.1:1", { nodePiManager: false }), modules);
    openApps.push(app);

    await app.close();

    expect(shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it("shuts down core sessions once when session routes are enabled", async () => {
    const modules = createServerModules(config("http://127.0.0.1:1", { nodePiManager: true }));
    const shutdownSpy = vi.spyOn(modules.sessions, "shutdownAll").mockResolvedValue(undefined);
    const app = buildApp(config("http://127.0.0.1:1", { nodePiManager: true }), modules);
    openApps.push(app);

    await app.close();

    expect(shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it("serves current session history and leaves unsupported transcripts outside the session index", async () => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), "pi-science-session-")));
    const legacyDir = join(workspace, ".pi-science", "sessions", "encoded");
    const legacyPath = join(legacyDir, "legacy.jsonl");
    const prior = (id: string) =>
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        cwd: workspace,
        timestamp: "2026-07-23T00:00:00.000Z",
      }) + "\n";
    await mkdir(legacyDir, { recursive: true });
    await writeFile(legacyPath, prior("legacy"));
    await writeSessionFixture(workspace, "session-1", [
      { id: "m1", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
      { id: "m2", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
    ]);
    const unsupported = sessionFixturePath(workspace, "wrong-format");
    await writeFile(unsupported, prior("wrong-format"));
    const settings = config("http://127.0.0.1:1", { nodeSessions: true, nodePiManager: true });
    const modules = createServerModules(settings);
    const app = buildApp(settings, modules);
    openApps.push(app);
    await app.ready();
    await modules.sessionRegistry.register(workspace, "wrong-format", unsupported);
    const query = `?cwd=${encodeURIComponent(workspace)}`;
    try {
      const listed = await app.inject({ method: "GET", url: "/api/sessions" + query });
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toMatchObject([{ id: "session-1", cwd: workspace }]);
      const history = await app.inject({
        method: "GET",
        url: "/api/sessions/session-1/messages" + query,
      });
      expect(history.statusCode).toBe(200);
      expect(history.json()).toMatchObject({
        messages: [
          { id: "m1", role: "user", content: [{ type: "text", text: "hello" }] },
          { id: "m2", role: "assistant", content: [{ type: "text", text: "hi" }] },
        ],
      });
      for (const id of ["legacy", "wrong-format"]) {
        expect(
          (await app.inject({ method: "GET", url: `/api/sessions/${id}/messages` + query }))
            .statusCode,
        ).toBe(404);
        expect(
          (await app.inject({ method: "DELETE", url: `/api/sessions/${id}` + query })).statusCode,
        ).toBe(200);
      }
      expect(await readFile(legacyPath, "utf8")).toBe(prior("legacy"));
      expect(await readFile(unsupported, "utf8")).toBe(prior("wrong-format"));
    } finally {
      await app.close();
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it.skipIf(process.platform === "win32")(
    "enforces workspace boundaries for native file reads",
    async () => {
      const workspace = join(
        tmpdir(),
        `pi-science-files-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      );
      await mkdir(join(workspace, ".pi-science"), { recursive: true });
      await mkdir(join(workspace, "node_modules", "demo"), { recursive: true });
      await writeFile(join(workspace, "notes.txt"), "hello", "utf8");
      await writeFile(join(workspace, "pic.webp"), "RIFF\\x00\\x00\\x00\\x00WEBPVP8 ", "utf8");
      const outside = `${workspace}-outside.txt`;
      await writeFile(outside, "secret", "utf8");
      await symlink(outside, join(workspace, "escape.txt"));
      const app = buildApp(config("http://127.0.0.1:1", { nodeFiles: true }));
      openApps.push(app);
      const listed = await app.inject({
        method: "GET",
        url: `/api/files?cwd=${encodeURIComponent(workspace)}`,
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "notes.txt", isDir: false })]),
      );
      expect(listed.json()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "node_modules" })]),
      );
      const served = await app.inject({
        method: "GET",
        url: `/api/files/serve/notes.txt?cwd=${encodeURIComponent(workspace)}`,
      });
      expect(served.statusCode).toBe(200);
      expect(served.body).toBe("hello");
      const servedWebp = await app.inject({
        method: "GET",
        url: `/api/files/serve/pic.webp?cwd=${encodeURIComponent(workspace)}`,
      });
      expect(servedWebp.statusCode).toBe(200);
      expect(servedWebp.headers["content-type"]).toBe("image/webp");
      const read = await app.inject({
        method: "GET",
        url: `/api/files/notes.txt?cwd=${encodeURIComponent(workspace)}`,
      });
      expect(read.statusCode).toBe(200);
      expect(read.json()).toMatchObject({
        path: "notes.txt",
        encoding: "utf8",
        data: "hello",
        size: 5,
      });
      const base64 = await app.inject({
        method: "GET",
        url: `/api/files/notes.txt?cwd=${encodeURIComponent(workspace)}&format=base64`,
      });
      expect(base64.json()).toMatchObject({ encoding: "base64", data: "aGVsbG8=" });
      const escaped = await app.inject({
        method: "GET",
        url: `/api/files/serve/../outside.txt?cwd=${encodeURIComponent(workspace)}`,
      });
      expect(escaped.statusCode).toBeGreaterThanOrEqual(400);
      const symlinkEscape = await app.inject({
        method: "GET",
        url: `/api/files/serve/escape.txt?cwd=${encodeURIComponent(workspace)}`,
      });
      expect(symlinkEscape.statusCode).toBeGreaterThanOrEqual(400);
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await rm(outside, { force: true });
    },
  );

  it("requires a model before creating a core session", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-pi-route-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    vi.stubEnv("PI_SCIENCE_HOME", join(workspace, "empty-home"));
    const app = buildApp(config("http://127.0.0.1:1", { nodePiManager: true }));
    openApps.push(app);
    const response = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { cwd: workspace },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: "invalid_model" });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("saves text edits through the content route and records provenance", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-content-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    await writeFile(join(workspace, "notes.txt"), "hello", "utf8");
    const app = buildApp(config("http://127.0.0.1:1", { nodeFiles: true }));
    openApps.push(app);
    const save = await app.inject({
      method: "POST",
      url: `/api/files/content?cwd=${encodeURIComponent(workspace)}`,
      payload: { path: "notes.txt", content: "updated" },
    });
    expect(save.statusCode).toBe(200);
    expect(save.json()).toMatchObject({ ok: true, path: "notes.txt", size: 7 });
    const readBack = await app.inject({
      method: "GET",
      url: `/api/files/notes.txt?cwd=${encodeURIComponent(workspace)}`,
    });
    expect(readBack.json()).toMatchObject({
      path: "notes.txt",
      encoding: "utf8",
      data: "updated",
      size: 7,
    });
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("rejects binary files and path escapes on the content route", async () => {
    const workspace = join(
      tmpdir(),
      `pi-science-content-bin-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    await writeFile(join(workspace, "blob.bin"), Buffer.from([0, 159, 146, 150]), "utf8");
    const app = buildApp(config("http://127.0.0.1:1", { nodeFiles: true }));
    openApps.push(app);
    const binary = await app.inject({
      method: "POST",
      url: `/api/files/content?cwd=${encodeURIComponent(workspace)}`,
      payload: { path: "blob.bin", content: "tampered" },
    });
    expect(binary.statusCode).toBe(400);
    expect(binary.json()).toMatchObject({ error: expect.stringContaining("binary") });
    const escape = await app.inject({
      method: "POST",
      url: `/api/files/content?cwd=${encodeURIComponent(workspace)}`,
      payload: { path: "../outside.txt", content: "x" },
    });
    expect(escape.statusCode).toBe(403);
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

it("binds worker policy authority to the actual listening address with an ephemeral port", async () => {
  const settings = config("", { nodeSettings: false });
  const modules = createServerModules(settings, { sqliteEnabled: false });
  const configureBackend = vi.spyOn(modules, "configureBackendUrl");
  const app = buildApp(settings, modules);
  openApps.push(app);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  expect(configureBackend).toHaveBeenCalledWith(address);
});

it("starts storage once and closes producers before storage even if a runtime fails to stop", async () => {
  const modules = createServerModules(config(""));
  const order: string[] = [];
  const start = vi.spyOn(modules.stateStore, "start");
  vi.spyOn(modules.memoryBackground, "start").mockImplementation(() => {});
  vi.spyOn(modules.memoryBackground, "stop").mockImplementation(async () => {
    order.push("memory");
  });
  vi.spyOn(modules.sessions, "shutdownAll").mockImplementation(async () => {
    order.push("sessions");
    throw new Error("injected stop failure");
  });
  const shutdownJobs = modules.jobs.shutdown.bind(modules.jobs);
  vi.spyOn(modules.jobs, "shutdown").mockImplementation(async () => {
    order.push("jobs");
    await shutdownJobs();
  });
  const close = modules.stateStore.close.bind(modules.stateStore);
  vi.spyOn(modules.stateStore, "close").mockImplementation(async () => {
    order.push("storage");
    await close();
  });
  const app = buildApp(config(""), modules);
  try {
    await app.ready();
    expect(start).toHaveBeenCalledTimes(1);
    await expect(app.close()).rejects.toThrow("Server shutdown failed");
    expect(order).toEqual(["memory", "sessions", "jobs", "storage"]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("fails startup when the required state worker cannot initialize", async () => {
  const modules = createServerModules(config(""));
  vi.spyOn(modules.stateStore, "start").mockRejectedValue(new Error("injected state failure"));
  const background = vi.spyOn(modules.memoryBackground, "start");
  const app = buildApp(config(""), modules);
  try {
    await expect(app.ready()).rejects.toThrow("injected state failure");
    expect(background).not.toHaveBeenCalled();
  } finally {
    await app.close();
    vi.restoreAllMocks();
  }
});
