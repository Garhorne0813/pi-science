import { createHash } from "node:crypto";
import {
  persistArtifactBytes,
  resolveArtifactContent,
} from "../../runtime/artifacts/artifact-content-store.js";
import { appendJsonLine, workspaceFile } from "../persistence.js";
import { EnvironmentRepository } from "./repositories/environment-repository.js";
import { ExecutionRepository } from "../../runtime/executions/execution-repository.js";
import { copyFile, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JobRecord } from "../../runtime/jobs/job-coordinator.js";
import { JobRepository } from "./repositories/job-repository.js";
import { fingerprintPaths, WorkspaceRepository } from "./repositories/workspace-repository.js";
import { checksum, loadMigrations } from "./migrations.js";
import { InMemorySqliteStateStore, SqliteStateStore } from "./state-store.js";

const stores: SqliteStateStore[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function store(): Promise<InMemorySqliteStateStore> {
  const value = new InMemorySqliteStateStore();
  stores.push(value);
  await value.start();
  return value;
}

function completedJob(cwd: string): JobRecord {
  return {
    job_id: "job_1234567890abcdef",
    command: [process.execPath, "-e", "process.exit(0)"],
    cwd,
    surface: "local",
    status: "succeeded",
    created_at: new Date(1_000).toISOString(),
    started_at: new Date(1_100).toISOString(),
    ended_at: new Date(1_200).toISOString(),
    return_code: 0,
    stdout: "",
    stderr: "",
    artifact_ids: [],
    environment: {},
    requirement: {},
  };
}

function runningJob(cwd: string): JobRecord {
  return {
    job_id: "job_fedcba0987654321",
    command: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
    cwd,
    surface: "local",
    status: "running",
    created_at: new Date(2_000).toISOString(),
    started_at: new Date(2_100).toISOString(),
    return_code: null,
    stdout: "source-only",
    stderr: "",
    artifact_ids: [],
    environment: {},
    requirement: {},
  };
}

describe("SQLite state store", () => {
  it("starts the worker, applies migrations, and rolls back a failed batch", async () => {
    const state = await store();
    expect(state.diagnostics()).toMatchObject({ status: "ready", schema_version: 10 });

    await expect(
      state.batch([
        {
          sql: "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES (?, ?, 1, 1, 1, 1)",
          params: ["project-one", "one"],
        },
        {
          sql: "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES (?, ?, 1, 1, 1, 1)",
          params: ["project-one", "duplicate"],
        },
      ]),
    ).rejects.toThrow();

    expect(await state.get<{ count: number }>("SELECT COUNT(*) AS count FROM projects")).toEqual({
      count: 0,
    });
  });

  it("upgrades the main v7 schema, rolls back interrupted DDL and backfills existing jobs", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-main-v7-"));
    directories.push(cwd);
    const path = join(cwd, "state.sqlite");
    const migrations = await loadMigrations();
    const mainSchema = migrations.slice(0, 7);
    const legacy = new SqliteStateStore({ path, migrations: mainSchema });
    stores.push(legacy);
    await legacy.start();
    const job = completedJob(await realpath(cwd));
    job.artifact_ids = ["legacy-table"];
    const contents = Buffer.from("value\n42\n");
    const sha256 = createHash("sha256").update(contents).digest("hex");
    await persistArtifactBytes(job.cwd, sha256, contents);
    const artifacts = workspaceFile(job.cwd, "artifacts.jsonl");
    await appendJsonLine(artifacts, {
      artifact_id: "legacy-table",
      version: 1,
      published_at: job.ended_at,
      path: "legacy-table.csv",
      sha256,
    });
    await appendJsonLine(artifacts, {
      artifact_id: "legacy-table",
      version: 2,
      published_at: "2026-01-01T00:00:00.000Z",
    });
    await new JobRepository(legacy).save(job);
    const prefix = join(cwd, "main-environment");
    await legacy.run(
      `INSERT INTO environment_revisions (revision_id, environment_id, name, display_name, language, status, prefix, packages_json, platform, created_at, updated_at)
         VALUES ('rev-old', 'env-old', 'science', 'Science', 'python', 'ready', ?, '["numpy=1.26"]', ?, 1000, 1000)`,
      [prefix, process.platform],
    );
    await legacy.run(
      "INSERT INTO memory_settings (owner_id, revision, data) VALUES ('owner', 3, ?)",
      ['{"enabled":false}'],
    );
    await legacy.close();

    const brokenSql = migrations[7]!.sql + "\nSELECT * FROM missing_migration_table;";
    const broken = new SqliteStateStore({
      path,
      migrations: [
        ...mainSchema,
        { ...migrations[7]!, sql: brokenSql, checksum: checksum(brokenSql) },
      ],
    });
    stores.push(broken);
    await expect(broken.start()).rejects.toThrow();
    await broken.close();

    const upgraded = new SqliteStateStore({ path });
    stores.push(upgraded);
    await upgraded.start();
    const jobs = new JobRepository(upgraded);
    const executions = new ExecutionRepository(upgraded);
    await jobs.backfillExecutions();
    await jobs.backfillExecutions();
    const saved = await jobs.get(job.cwd, job.job_id);
    expect(saved).toMatchObject({
      status: job.status,
      created_at: job.created_at,
      artifact_ids: ["legacy-table"],
      execution_id: expect.any(String),
    });
    expect(await executions.list(job.cwd)).toMatchObject([
      {
        execution_id: saved!.execution_id,
        status: "succeeded",
        correlation: { job_id: job.job_id },
        ended_at: job.ended_at,
        result: { exit_code: 0 },
        artifacts: [{ artifact_id: "legacy-table", version: 1, relation: "output" }],
      },
    ]);
    const artifact = await resolveArtifactContent(job.cwd, "legacy-table.csv", sha256);
    try {
      expect(await artifact.handle.readFile()).toEqual(contents);
    } finally {
      await artifact.handle.close();
    }
    expect(await new EnvironmentRepository(upgraded).findReady("rev-old")).toMatchObject({
      status: "ready",
      prefix,
      packages: ["numpy=1.26"],
    });
    expect(
      await upgraded.get("SELECT revision, data FROM memory_settings WHERE owner_id = 'owner'"),
    ).toEqual({ revision: 3, data: '{"enabled":false}' });
    await upgraded.close();

    await expect(legacy.start()).rejects.toThrow();
  }, 15_000);

  it("accepts checksums from the previously shipped compatible MCP migrations", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-compatible-migrations-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const initial = new SqliteStateStore({ path });
    let reopened: SqliteStateStore | undefined;
    try {
      await initial.start();
      await initial.run(
        "UPDATE schema_migrations SET checksum = '502092b1102857c4affd53158935ed0b1b862245397077da72e25c0a547b8a96' WHERE version = 3",
      );
      await initial.run(
        "UPDATE schema_migrations SET checksum = 'd89e957d8ad3894af8b0ea976658055e2477bea5e0ba4cc13e26ef128693410c' WHERE version = 4",
      );
      await initial.close();

      reopened = new SqliteStateStore({ path });
      await expect(reopened.start()).resolves.toBeUndefined();
      expect(reopened.diagnostics().schema_version).toBe(10);
    } finally {
      await reopened?.close();
      await initial.close();
    }
  }, 15_000);

  it("migrates project MCP bindings and tool grants into global connector settings", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-mcp-global-migration-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const migrations = await loadMigrations();
    const legacy = new SqliteStateStore({ path, migrations: migrations.slice(0, 2) });
    let upgraded: SqliteStateStore | undefined;
    try {
      await legacy.start();
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-1', 'one', 1, 1, 1, 1)",
      );
      await legacy.run(
        `INSERT INTO mcp_connectors (connector_id, name, display_name, description, source, transport, endpoint_url, command, args_json, socket_path, runtime_config_json, credential_ref, revision, created_at, updated_at)
         VALUES ('mcp-1', 'papers', 'Papers', '', 'custom', 'stdio', NULL, 'node', '[]', NULL, '{"lifecycle":"lazy","expose_resources":true,"include_tools":[],"exclude_tools":[],"environment":{},"headers":{},"auth":"none","allow_private":false}', NULL, 1, 1, 1)`,
      );
      await legacy.run(
        "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES ('project-1', 'mcp-1', 1, '[\"search\"]', '[]', 'custom', 1, 1, 2)",
      );
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-1', 'mcp-1', 'search', 'allow', 3)",
      );
      await legacy.close();

      upgraded = new SqliteStateStore({ path });
      await upgraded.start();
      expect(
        await upgraded.get(
          "SELECT enabled, include_tools_json, approval_mode FROM mcp_connectors WHERE connector_id = 'mcp-1'",
        ),
      ).toEqual({ enabled: 1, include_tools_json: '["search"]', approval_mode: "custom" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_global_tool_grants WHERE connector_id = 'mcp-1' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_project_tool_grants WHERE project_id = 'project-1' AND connector_id = 'mcp-1' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await upgraded.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('mcp_project_bindings', 'mcp_tool_grants')",
        ),
      ).toEqual({ count: 0 });
    } finally {
      await upgraded?.close();
      await legacy.close();
    }
  }, 15_000);

  it("records scope conflicts and fails closed instead of selecting one project policy", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-mcp-conflict-migration-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const migrations = await loadMigrations();
    const legacy = new SqliteStateStore({ path, migrations: migrations.slice(0, 2) });
    let upgraded: SqliteStateStore | undefined;
    try {
      await legacy.start();
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-1', 'one', 1, 1, 1, 1)",
      );
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-2', 'two', 1, 1, 1, 1)",
      );
      await legacy.run(
        `INSERT INTO mcp_connectors (connector_id, name, display_name, description, source, transport, endpoint_url, command, args_json, socket_path, runtime_config_json, credential_ref, revision, created_at, updated_at)
         VALUES ('mcp-conflict', 'conflict', 'Conflict', '', 'custom', 'stdio', NULL, 'node', '[]', NULL, '{"lifecycle":"lazy","expose_resources":true,"include_tools":[],"exclude_tools":[],"environment":{},"headers":{},"auth":"none","allow_private":false}', NULL, 1, 1, 1)`,
      );
      await legacy.run(
        "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES ('project-1', 'mcp-conflict', 1, '[\"search\"]', '[]', 'custom', 1, 1, 2)",
      );
      await legacy.run(
        "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES ('project-2', 'mcp-conflict', 0, '[\"other\"]', '[]', 'ask', 1, 1, 3)",
      );
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-1', 'mcp-conflict', 'search', 'allow', 4)",
      );
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-2', 'mcp-conflict', 'search', 'deny', 5)",
      );
      await legacy.close();

      upgraded = new SqliteStateStore({ path });
      await upgraded.start();
      expect(
        await upgraded.get(
          "SELECT enabled, include_tools_json, approval_mode FROM mcp_connectors WHERE connector_id = 'mcp-conflict'",
        ),
      ).toEqual({ enabled: 0, include_tools_json: "[]", approval_mode: "ask" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_global_tool_grants WHERE connector_id = 'mcp-conflict' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "ask" });
      expect(
        await upgraded.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM mcp_scope_migration_conflicts WHERE connector_id = 'mcp-conflict'",
        ),
      ).toEqual({ count: 4 });
      const conflict = await upgraded.get<{ project_ids_json: string }>(
        "SELECT project_ids_json FROM mcp_scope_migration_conflicts WHERE connector_id = 'mcp-conflict' AND conflict_kind = 'tool_grant' AND tool_name = 'search'",
      );
      expect(JSON.parse(conflict!.project_ids_json)).toEqual(
        expect.arrayContaining(["project-1", "project-2"]),
      );
      expect(
        await upgraded.all(
          "SELECT project_id, decision FROM mcp_project_tool_grants WHERE connector_id = 'mcp-conflict' AND tool_name = 'search' ORDER BY project_id",
        ),
      ).toEqual([
        { project_id: "project-1", decision: "allow" },
        { project_id: "project-2", decision: "deny" },
      ]);
    } finally {
      await upgraded?.close();
      await legacy.close();
    }
  }, 15_000);

  it("does not promote a tool grant that was absent from another project", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-mcp-missing-grant-migration-"));
    directories.push(root);
    const path = join(root, "state.sqlite");
    const migrations = await loadMigrations();
    const legacy = new SqliteStateStore({ path, migrations: migrations.slice(0, 2) });
    stores.push(legacy);
    let upgraded: SqliteStateStore | undefined;
    try {
      await legacy.start();
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-1', 'one', 1, 1, 1, 1)",
      );
      await legacy.run(
        "INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at) VALUES ('project-2', 'two', 1, 1, 1, 1)",
      );
      await legacy.run(
        `INSERT INTO mcp_connectors (connector_id, name, display_name, description, source, transport, endpoint_url, command, args_json, socket_path, runtime_config_json, credential_ref, revision, created_at, updated_at)
         VALUES ('mcp-partial', 'partial', 'Partial', '', 'custom', 'stdio', NULL, 'node', '[]', NULL, '{"lifecycle":"lazy","expose_resources":true,"include_tools":[],"exclude_tools":[],"environment":{},"headers":{},"auth":"none","allow_private":false}', NULL, 1, 1, 1)`,
      );
      for (const project of ["project-1", "project-2"]) {
        await legacy.run(
          "INSERT INTO mcp_project_bindings (project_id, connector_id, enabled, include_tools_json, exclude_tools_json, approval_mode, revision, created_at, updated_at) VALUES (?, 'mcp-partial', 1, '[]', '[]', 'custom', 1, 1, 2)",
          [project],
        );
      }
      await legacy.run(
        "INSERT INTO mcp_tool_grants (project_id, connector_id, tool_name, decision, updated_at) VALUES ('project-1', 'mcp-partial', 'search', 'allow', 3)",
      );
      await legacy.close();

      upgraded = new SqliteStateStore({ path });
      stores.push(upgraded);
      await upgraded.start();
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_global_tool_grants WHERE connector_id = 'mcp-partial' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "ask" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_project_tool_grants WHERE project_id = 'project-1' AND connector_id = 'mcp-partial' AND tool_name = 'search'",
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await upgraded.get(
          "SELECT decision FROM mcp_project_tool_grants WHERE project_id = 'project-2' AND connector_id = 'mcp-partial' AND tool_name = 'search'",
        ),
      ).toBeNull();
      const conflict = await upgraded.get<{ project_ids_json: string }>(
        "SELECT project_ids_json FROM mcp_scope_migration_conflicts WHERE connector_id = 'mcp-partial' AND conflict_kind = 'tool_grant' AND tool_name = 'search'",
      );
      expect(JSON.parse(conflict!.project_ids_json)).toEqual(
        expect.arrayContaining(["project-1", "project-2"]),
      );
    } finally {
      await upgraded?.close();
      await legacy.close();
    }
  }, 15_000);

  it("keeps job history attached to project identity after a workspace rename", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-sqlite-rename-"));
    directories.push(root);
    const source = join(root, "source");
    const destination = join(root, "destination");
    await mkdir(source);
    const state = await store();
    const workspaces = new WorkspaceRepository(state);
    const jobs = new JobRepository(state, workspaces);

    const saved = await jobs.save(completedJob(source));
    const sourceLocation = (await workspaces.getByPath(source))!;
    const projectId = sourceLocation.project_id;
    await rename(source, destination);
    const canonicalDestination = await realpath(destination);
    await workspaces.moveLocation(projectId, sourceLocation.path, canonicalDestination, true);

    expect(await jobs.list(destination, 10)).toEqual([
      expect.objectContaining({ job_id: saved.job_id, cwd: canonicalDestination }),
    ]);

    await mkdir(source);
    await workspaces.rememberWorkspace(source);
    expect(await jobs.list(source, 10)).toEqual([]);
  });

  it("keeps jobs isolated when a workspace is copied with the same project manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-sqlite-copy-"));
    directories.push(root);
    const source = join(root, "source");
    const copy = join(root, "copy");
    await mkdir(source);
    await mkdir(join(copy, ".pi-science"), { recursive: true });
    const state = await store();
    const workspaces = new WorkspaceRepository(state);
    const jobs = new JobRepository(state, workspaces);

    const saved = await jobs.save(runningJob(source));
    await copyFile(
      join(source, ".pi-science", "project.json"),
      join(copy, ".pi-science", "project.json"),
    );
    await workspaces.rememberWorkspace(copy);

    expect(await jobs.list(copy, 10)).toEqual([]);
    expect(await jobs.get(copy, saved.job_id)).toBeNull();
    expect(await jobs.cancel(copy, saved.job_id, Date.now())).toBeNull();
    expect((await jobs.get(source, saved.job_id))?.status).toBe("running");
  });

  it("reconciles pins removed from a changed legacy source", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-science-sqlite-pins-"));
    directories.push(root);
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, ".pi-science"), { recursive: true });
    const canonicalWorkspace = await realpath(workspace);
    const state = await store();
    const workspaces = new WorkspaceRepository(state);
    const managedFingerprint = fingerprintPaths([]);

    await workspaces.importLegacy({
      registered_paths: [canonicalWorkspace],
      pinned_paths: [canonicalWorkspace],
      managed_paths: [],
      registered_fingerprint: "registered-v1",
      pinned_fingerprint: "pinned-v1",
      managed_fingerprint: managedFingerprint,
    });
    expect((await workspaces.listPinned()).map((location) => location.path)).toEqual([
      canonicalWorkspace,
    ]);

    await workspaces.importLegacy({
      registered_paths: [canonicalWorkspace],
      pinned_paths: [],
      managed_paths: [],
      registered_fingerprint: "registered-v1",
      pinned_fingerprint: "pinned-v2",
      managed_fingerprint: managedFingerprint,
    });
    expect(await workspaces.listPinned()).toEqual([]);
  });
});
