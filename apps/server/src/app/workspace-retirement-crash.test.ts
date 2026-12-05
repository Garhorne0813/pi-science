import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { createServerModules } from "./server-modules.js";
import type { ServerConfig } from "../config/config.js";
import { configPath, workspaceStateRoot } from "../storage/persistence.js";
import { workspaceRetirementDirectoryName } from "../support/workspace-retirement-path.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function settings(): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    corsOrigins: [],
    maxBodyBytes: 10 * 1024 * 1024,
    upstreamTimeoutMs: 30_000,
    nodeSessions: true,
    nodeSse: false,
    nodeFiles: false,
    nodePiManager: true,
    logLevel: "silent",
  };
}

it("completes a workspace retirement after the deleting process is SIGKILLed during cleanup", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-retire-kill-")));
  const source = join(root, "workspace");
  vi.stubEnv("PI_SCIENCE_HOME", join(root, "state"));
  vi.stubEnv("PI_SCIENCE_WORKSPACES", root);
  await mkdir(join(source, ".pi-science"), { recursive: true });
  await writeFile(join(source, "old.txt"), "old files");
  // Keep the recursive cleanup running long enough to kill it after the SQLite move commits.
  for (let directoryIndex = 0; directoryIndex < 50; directoryIndex += 1) {
    const directory = join(source, "tree", `d${directoryIndex}`);
    await mkdir(directory, { recursive: true });
    await Promise.all(
      Array.from({ length: 100 }, (_, fileIndex) =>
        writeFile(join(directory, `f${fileIndex}.txt`), "x"),
      ),
    );
  }

  const start = async () => {
    const modules = createServerModules(settings(), { sqliteEnabled: true });
    vi.spyOn(modules.mcp, "ensureBuiltins").mockResolvedValue(undefined);
    const app = buildApp(settings(), modules);
    await app.ready();
    return { app, modules };
  };

  let running = await start();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const opened = await running.app.inject({
      method: "POST",
      url: "/api/workspaces/open",
      payload: { path: source },
    });
    expect(opened.statusCode, opened.body).toBe(200);
    const oldProject = opened.json().project_id as string;
    await running.modules.stateStore.core(source, {
      action: "create",
      sessionId: "old-session",
      ownership: { purpose: "conversation" },
    });
    await running.modules.events.publish(source, "old-session", {
      type: "fixture",
      text: "old event",
    });
    await mkdir(workspaceStateRoot(source), { recursive: true });
    await writeFile(join(workspaceStateRoot(source), "old.txt"), "old metadata");
    await running.app.close();

    const childScript = `
        import { createServerModules } from ${JSON.stringify(new URL("./server-modules.ts", import.meta.url).href)};
        import { buildApp } from ${JSON.stringify(new URL("./app.ts", import.meta.url).href)};
        const [source] = process.argv.slice(1);
        const settings = JSON.parse(process.env.PI_SCIENCE_TEST_SETTINGS);
        const modules = createServerModules(settings, { sqliteEnabled: true });
        modules.mcp.ensureBuiltins = async () => {};
        const app = buildApp(settings, modules);
        process.stdout.write("deleting\\n");
        const response = await app.inject({
          method: "DELETE",
          url: "/api/workspaces/delete",
          payload: { path: source },
        });
        process.stdout.write("status:" + response.statusCode + "\\n");
        if (response.statusCode === 200) process.stdout.write("completed\\n");
        await app.close();
      `;
    child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", childScript, source],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PI_SCIENCE_TEST_SETTINGS: JSON.stringify(settings()) },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
    const exit = once(child, "exit");

    const database = new DatabaseSync(configPath("state.sqlite"), {
      readOnly: true,
      timeout: 1_000,
    });
    let token: string | undefined;
    try {
      const readRetirement = database.prepare(
        `SELECT token, NOT EXISTS (
             SELECT 1 FROM project_locations l
              WHERE l.canonical_path = r.workspace_path AND l.project_id = r.project_id
           ) AS retired
           FROM workspace_retirements r WHERE r.workspace_path = ?`,
      );
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        try {
          const row = readRetirement.get(source) as
            | { token?: string; retired?: number }
            | undefined;
          if (row?.token && Number(row.retired) === 1) {
            token = row.token;
            break;
          }
        } catch {
          // The deleting process may hold a write transaction; retry.
        }
        await delay(5);
      }
    } finally {
      database.close();
    }
    expect(
      token,
      `child exited before the kill point\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    ).toBeDefined();
    child.kill("SIGKILL");
    expect(await exit).toEqual([null, "SIGKILL"]);
    expect(stdout).not.toContain("completed");

    // A replacement created at the original path after the crash must survive the retry.
    await mkdir(join(source, ".pi-science"), { recursive: true });
    const replacement = join(source, ".pi-science", "replacement.txt");
    await writeFile(replacement, "new files");

    running = await start();
    expect(await running.modules.workspaces.getRetirement(source)).toMatchObject({
      project_id: oldProject,
      retired: 1,
    });
    const blocked = await running.app.inject({
      method: "POST",
      url: "/api/workspaces/open",
      payload: { path: source },
    });
    expect(blocked.statusCode, blocked.body).toBe(409);

    const deleted = await running.app.inject({
      method: "DELETE",
      url: "/api/workspaces/delete",
      payload: { path: source },
    });
    expect(deleted.statusCode, deleted.body).toBe(200);

    const staged = join(root, workspaceRetirementDirectoryName(token!));
    await expect(stat(staged)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(workspaceStateRoot(source))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(replacement, "utf8")).toBe("new files");
    expect(await running.modules.workspaces.getRetirement(source)).toBeNull();
    expect(
      await running.modules.stateStore.all("SELECT workspace_path FROM core_sessions"),
    ).toEqual([{ workspace_path: expect.stringContaining("retired-workspaces") }]);
    expect(
      await running.modules.stateStore.all("SELECT workspace_path FROM session_events"),
    ).toEqual([{ workspace_path: expect.stringContaining("retired-workspaces") }]);
    expect(await running.modules.stateStore.all("PRAGMA integrity_check")).toEqual([
      { integrity_check: "ok" },
    ]);
    expect(await running.modules.stateStore.all("PRAGMA foreign_key_check")).toEqual([]);

    const reopened = await running.app.inject({
      method: "POST",
      url: "/api/workspaces/open",
      payload: { path: source },
    });
    expect(reopened.statusCode, reopened.body).toBe(200);
    expect(reopened.json().project_id).not.toBe(oldProject);
    const sessions = await running.app.inject(`/api/sessions?cwd=${encodeURIComponent(source)}`);
    expect(sessions.json()).toEqual([]);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit.catch(() => undefined);
    }
    await running.app.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
