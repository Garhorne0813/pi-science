import { randomUUID } from "node:crypto";
import type { ProjectManifest } from "../../../project/project-registry.js";
import type { SqliteStateStore } from "../state-store.js";
import { ApplicationError } from "../../../modules/application-error.js";
import { assertNotWorkspaceRetirementPath } from "../../../support/workspace-retirement-path.js";

export const retirementPathMatch =
  process.platform === "win32" ? "workspace_path = ? COLLATE NOCASE" : "workspace_path = ?";

export async function assertWorkspaceNotRetiring(store: SqliteStateStore, path: string) {
  if (await store.get(`SELECT 1 FROM workspace_retirements WHERE ${retirementPathMatch}`, [path]))
    throw new ApplicationError(
      "conflict",
      "workspace_catalog",
      "Workspace deletion is pending. Retry deletion before reusing this path",
    );
}

type ProjectRow = { id: string; name: string; created_at: number; updated_at: number; version: 1 };

export async function readRegisteredProject(
  store: SqliteStateStore,
  path: string,
): Promise<ProjectManifest | null> {
  const row = await store.get<ProjectRow>(
    `SELECT p.project_id AS id, p.name, p.manifest_version AS version, p.created_at, p.updated_at
       FROM project_locations l JOIN projects p ON p.project_id = l.project_id
      WHERE l.canonical_path = ? AND p.project_id NOT GLOB 'project_missing_*'
        AND NOT EXISTS (SELECT 1 FROM workspace_retirements WHERE ${retirementPathMatch})`,
    [path, path],
  );
  if (!row) await assertWorkspaceNotRetiring(store, path);
  return row
    ? {
        ...row,
        created_at: new Date(row.created_at).toISOString(),
        updated_at: new Date(row.updated_at).toISOString(),
      }
    : null;
}

export async function ensureRegisteredProject(
  store: SqliteStateStore,
  path: string,
  name: string,
): Promise<ProjectManifest> {
  assertNotWorkspaceRetirementPath(path);
  const existing = await readRegisteredProject(store, path);
  if (existing) return existing;
  const id = `project_${randomUUID()}`;
  const now = Date.now();
  await store.batch([
    {
      sql: `INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at)
           SELECT ?, ?, 1, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM project_locations
              WHERE canonical_path = ? AND project_id NOT GLOB 'project_missing_*')
             AND NOT EXISTS (SELECT 1 FROM workspace_retirements WHERE ${retirementPathMatch})`,
      params: [id, name, now, now, now, path, path],
    },
    {
      sql: `INSERT INTO project_locations (canonical_path, project_id, is_managed, is_pinned, last_seen_at)
           SELECT ?, project_id, 0, 0, ? FROM projects WHERE project_id = ?
           ON CONFLICT(canonical_path) DO UPDATE SET
             project_id = excluded.project_id, missing_since = NULL, last_seen_at = excluded.last_seen_at
           WHERE project_locations.project_id GLOB 'project_missing_*'`,
      params: [path, now, id],
    },
  ]);
  const project = await readRegisteredProject(store, path);
  if (!project) throw new Error("Workspace registration did not create a project");
  return project;
}

export async function renameRegisteredProject(
  store: SqliteStateStore,
  id: string,
  name: string,
): Promise<void> {
  await store.run("UPDATE projects SET name = ?, updated_at = ? WHERE project_id = ?", [
    name,
    Date.now(),
    id,
  ]);
}
