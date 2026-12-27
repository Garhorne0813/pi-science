import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpRepository } from "../storage/sqlite/repositories/mcp-repository.js";
import { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { InMemorySqliteStateStore } from "../storage/sqlite/state-store.js";
import { McpConnectorService } from "./connector-service.js";
import { MCP_RUNTIME_SNAPSHOT, McpRuntimeProjection } from "./runtime-projection.js";

const stores: InMemorySqliteStateStore[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

it("publishes project grants and retires only the affected connector and workspace", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-mcp-grant-scope-")));
  directories.push(root);
  const cwd = join(root, "project");
  const other = join(root, "other");
  await Promise.all(
    [cwd, other].map((path) => mkdir(join(path, ".pi-science"), { recursive: true })),
  );
  const state = new InMemorySqliteStateStore();
  stores.push(state);
  await state.start();
  const workspaces = new WorkspaceRepository(state);
  const repository = new McpRepository(state);
  const retire = vi.fn(async (_connectorId: string, _cwd?: string) => {});
  const reloadEnvironment = vi.fn(async () => {});
  const service = new McpConnectorService(
    repository,
    workspaces,
    { retire, reloadEnvironment },
    new McpRuntimeProjection(repository),
  );
  await workspaces.rememberWorkspace(cwd);
  await workspaces.rememberWorkspace(other);
  await service.ensureBuiltins();
  const unrelated = await readFile(join(other, MCP_RUNTIME_SNAPSHOT), "utf8");
  const connector = "mcp_builtin_paper_search";
  await service.setToolGrant(connector, "search_papers", "allow", cwd);
  expect(retire).not.toHaveBeenCalled();
  await service.setToolGrant(connector, "search_papers", "deny", cwd);
  const projected = await readFile(join(cwd, MCP_RUNTIME_SNAPSHOT), "utf8");
  expect(JSON.parse(projected).mcpServers["paper-search"].excludeTools).toContain("search_papers");
  await service.clearToolGrant(connector, "search_papers", cwd);
  expect(await readFile(join(other, MCP_RUNTIME_SNAPSHOT), "utf8")).toBe(unrelated);
  expect(retire.mock.calls).toEqual([
    [connector, cwd],
    [connector, cwd],
  ]);
  expect(reloadEnvironment).not.toHaveBeenCalled();

  retire.mockClear();
  await service.setSettings(connector, { enabled: true, approval_mode: "allow_all" });
  expect(retire).not.toHaveBeenCalled();
  expect(reloadEnvironment).not.toHaveBeenCalled();

  await service.setSettings(connector, { enabled: true, approval_mode: "ask" });
  expect(retire).toHaveBeenCalledExactlyOnceWith(connector, undefined);
  expect(reloadEnvironment).not.toHaveBeenCalled();
});

describe("MCP connector startup materialization", () => {
  it("marks a known workspace whose directory is gone instead of failing startup", async () => {
    const alive = await mkdtemp(join(tmpdir(), "pi-science-mcp-alive-"));
    const removed = await mkdtemp(join(tmpdir(), "pi-science-mcp-removed-"));
    directories.push(alive, removed);
    const state = new InMemorySqliteStateStore();
    stores.push(state);
    await state.start();
    const workspaces = new WorkspaceRepository(state);
    const repository = new McpRepository(state);
    const service = new McpConnectorService(
      repository,
      workspaces,
      undefined,
      new McpRuntimeProjection(repository),
    );

    await workspaces.rememberWorkspace(alive);
    await workspaces.rememberWorkspace(removed);
    const removedPath = await realpath(removed);
    // The registration outlives the directory, exactly as a deleted workspace
    // folder or a finished UAT run leaves it. Materializing it used to reject
    // the whole startup on the realpath inside validateWorkspaceCwd.
    await rm(removed, { recursive: true, force: true });

    await expect(service.ensureBuiltins()).resolves.toBeUndefined();

    const paths = (await workspaces.listKnown({ includeMissing: false })).map(
      (location) => location.path,
    );
    expect(paths).toContain(await realpath(alive));
    expect(paths).not.toContain(removedPath);
    const stale = (await workspaces.listKnown()).find((location) => location.path === removedPath);
    expect(stale?.missing_since).toBeTruthy();
  });
});
