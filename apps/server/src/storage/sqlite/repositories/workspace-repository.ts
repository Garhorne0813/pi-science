import { applicationState, withApplicationState } from "../../application-state-scope.js";
import { workspaceIdentity } from "../../../support/workspace-identity.js";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { ensureProject } from "../../../project/project-registry.js";
import { configPath, workspaceStateRoot } from "../../persistence.js";
import type { SqliteStateStore } from "../state-store.js";
import { assertWorkspaceNotRetiring, retirementPathMatch } from "./project-storage.js";
import { assertNotWorkspaceRetirementPath } from "../../../support/workspace-retirement-path.js";

interface WorkspaceRetirement {
  workspace_path: string;
  project_id: string;
  token: string;
  metadata_key: string;
  retired: number;
}

export interface WorkspaceLocationInput {
  project_id: string;
  name: string;
  manifest_version?: number;
  created_at?: string;
  updated_at?: string;
  canonical_path?: string;
  path?: string;
  preserve_path?: boolean;
  is_managed?: boolean;
  is_pinned?: boolean;
  last_opened_at?: string;
  touch?: boolean;
}

export interface WorkspaceLocation {
  project_id: string;
  name: string;
  manifest_version: number;
  canonical_path: string;
  path: string;
  is_managed: boolean;
  is_pinned: boolean;
  last_opened_at: string | null;
  last_seen_at: string;
  missing_since: string | null;
}

export class WorkspaceRepository {
  constructor(
    private readonly store: SqliteStateStore,
    private readonly sqliteProjects = false,
  ) {}

  async remember(input: WorkspaceLocationInput): Promise<WorkspaceLocation> {
    const rawPath = input.canonical_path ?? input.path ?? "";
    const path = input.preserve_path ? resolve(rawPath) : await canonicalPath(rawPath);
    if (!path) throw new Error("Workspace path is required");
    assertNotWorkspaceRetirementPath(rawPath, workspaceIdentity(path));
    const now = Date.now();
    const createdAt = timestamp(input.created_at) ?? now;
    const updatedAt = timestamp(input.updated_at) ?? now;
    const lastOpenedAt = input.touch === false ? null : (timestamp(input.last_opened_at) ?? now);
    await this.store.batch([
      {
        sql: `INSERT INTO projects (project_id, name, manifest_version, created_at, updated_at, last_seen_at)
              SELECT ?, ?, ?, ?, ?, ?
                WHERE NOT EXISTS (SELECT 1 FROM project_locations
                  WHERE canonical_path = ? AND project_id <> ? AND project_id NOT GLOB 'project_missing_*')
              ON CONFLICT(project_id) DO UPDATE SET
                name = excluded.name,
                manifest_version = excluded.manifest_version,
                updated_at = excluded.updated_at,
                last_seen_at = excluded.last_seen_at
              WHERE excluded.updated_at >= projects.updated_at`,
        params: [
          input.project_id,
          input.name || basename(path),
          input.manifest_version ?? 1,
          createdAt,
          updatedAt,
          now,
          path,
          input.project_id,
        ],
      },
      {
        sql: `INSERT INTO project_locations (canonical_path, project_id, is_managed, is_pinned, last_opened_at, last_seen_at, missing_since)
              VALUES (?, ?, ?, ?, ?, ?, NULL)
              ON CONFLICT(canonical_path) DO UPDATE SET
                project_id = excluded.project_id,
                is_managed = COALESCE(?, project_locations.is_managed),
                is_pinned = CASE WHEN excluded.is_pinned = 1 THEN 1 ELSE project_locations.is_pinned END,
                last_opened_at = excluded.last_opened_at,
                last_seen_at = excluded.last_seen_at,
                missing_since = NULL
              WHERE project_locations.project_id = excluded.project_id
                OR project_locations.project_id GLOB 'project_missing_*'`,
        params: [
          path,
          input.project_id,
          input.is_managed ? 1 : 0,
          input.is_pinned ? 1 : 0,
          lastOpenedAt,
          now,
          input.is_managed === undefined ? null : Number(input.is_managed),
        ],
      },
    ]);
    const location = await this.getByPath(path, true);
    if (!location || location.project_id !== input.project_id)
      throw new Error("Workspace location already belongs to a different project");
    return location;
  }

  async rememberWorkspace(
    cwd: string,
    options: { managed?: boolean; pinned?: boolean; touch?: boolean; preservePath?: boolean } = {},
  ): Promise<WorkspaceLocation> {
    const appScoped = this.sqliteProjects || applicationState() === this.store;
    const workspace = appScoped ? workspaceIdentity(cwd) : resolve(cwd);
    const manifest = await withApplicationState(appScoped ? this.store : undefined, () =>
      ensureProject(workspace),
    );
    return this.remember({
      project_id: manifest.id,
      name: manifest.name,
      manifest_version: manifest.version,
      created_at: manifest.created_at,
      updated_at: manifest.updated_at,
      canonical_path: workspace,
      preserve_path: appScoped || options.preservePath,
      is_managed: options.managed,
      is_pinned: options.pinned,
      ...(options.touch === false ? { last_opened_at: undefined } : {}),
      touch: options.touch,
    });
  }

  async rememberMissing(
    cwd: string,
    options: { pinned?: boolean; managed?: boolean; preservePath?: boolean } = {},
  ): Promise<WorkspaceLocation> {
    const path = options.preservePath ? resolve(cwd) : await canonicalPath(cwd);
    const existing = await this.getByPath(path, true);
    if (existing) {
      if (options.pinned) await this.setPinnedPath(path, true, true);
      await this.markMissing(path);
      return (await this.getByPath(path, true))!;
    }
    const manifest = missingWorkspaceManifest(path);
    const location = await this.remember({
      project_id: manifest.id,
      name: manifest.name,
      manifest_version: manifest.version,
      created_at: manifest.created_at,
      updated_at: manifest.updated_at,
      canonical_path: path,
      preserve_path: true,
      is_pinned: options.pinned,
      is_managed: options.managed,
      last_opened_at: undefined,
      touch: false,
    });
    await this.markMissing(path);
    return location;
  }

  async getByPath(pathValue: string, preservePath = false): Promise<WorkspaceLocation | null> {
    const path = preservePath ? resolve(pathValue) : await canonicalPath(pathValue);
    return path ? this.getByCanonicalPath(path) : null;
  }

  async getByCanonicalPath(path: string): Promise<WorkspaceLocation | null> {
    const row = await this.store.get<WorkspaceRow>(
      `SELECT p.project_id, p.name, p.manifest_version, l.canonical_path, l.is_managed, l.is_pinned,
              l.last_opened_at, l.last_seen_at, l.missing_since
         FROM project_locations l JOIN projects p ON p.project_id = l.project_id
        WHERE l.canonical_path = ?`,
      [path],
    );
    return row ? toLocation(row) : null;
  }

  async getByProject(projectId: string): Promise<WorkspaceLocation[]> {
    const rows = await this.store.all<WorkspaceRow>(
      `SELECT p.project_id, p.name, p.manifest_version, l.canonical_path, l.is_managed, l.is_pinned,
              l.last_opened_at, l.last_seen_at, l.missing_since
         FROM project_locations l JOIN projects p ON p.project_id = l.project_id
        WHERE l.project_id = ? ORDER BY l.last_opened_at DESC NULLS LAST, l.canonical_path`,
      [projectId],
    );
    return rows.map(toLocation);
  }

  async listKnown(options: { includeMissing?: boolean } = {}): Promise<WorkspaceLocation[]> {
    const rows = await this.store.all<WorkspaceRow>(
      `SELECT p.project_id, p.name, p.manifest_version, l.canonical_path, l.is_managed, l.is_pinned,
              l.last_opened_at, l.last_seen_at, l.missing_since
         FROM project_locations l JOIN projects p ON p.project_id = l.project_id
        WHERE NOT EXISTS (SELECT 1 FROM workspace_retirements r WHERE r.workspace_path = l.canonical_path)
        ${options.includeMissing === false ? "AND l.missing_since IS NULL" : ""}
        ORDER BY l.is_pinned DESC, l.last_opened_at DESC NULLS LAST, l.canonical_path`,
    );
    return rows.map(toLocation);
  }

  async listPinned(): Promise<WorkspaceLocation[]> {
    const rows = await this.store.all<WorkspaceRow>(
      `SELECT p.project_id, p.name, p.manifest_version, l.canonical_path, l.is_managed, l.is_pinned,
              l.last_opened_at, l.last_seen_at, l.missing_since
         FROM project_locations l JOIN projects p ON p.project_id = l.project_id
        WHERE l.is_pinned = 1
          AND NOT EXISTS (SELECT 1 FROM workspace_retirements r WHERE r.workspace_path = l.canonical_path)
        ORDER BY l.last_opened_at DESC NULLS LAST, l.canonical_path`,
    );
    return rows.map(toLocation);
  }

  async setPinned(pathOrProjectId: string, pinned: boolean): Promise<void> {
    const path = await canonicalPath(pathOrProjectId);
    const result = await this.store.run(
      `UPDATE project_locations SET is_pinned = ?
        WHERE canonical_path = ? OR project_id = ?`,
      [pinned ? 1 : 0, path, pathOrProjectId],
    );
    if (Number(result.changes) === 0)
      throw new Error(`Workspace location not found: ${pathOrProjectId}`);
  }

  async setPinnedPath(pathValue: string, pinned: boolean, preservePath = false): Promise<void> {
    const path = this.sqliteProjects
      ? workspaceIdentity(pathValue)
      : preservePath
        ? resolve(pathValue)
        : await canonicalPath(pathValue);
    const result = await this.store.run(
      "UPDATE project_locations SET is_pinned = ? WHERE canonical_path = ?",
      [pinned ? 1 : 0, path],
    );
    if (Number(result.changes) === 0 && pinned)
      throw new Error(`Workspace location not found: ${path}`);
  }

  async moveLocation(
    projectId: string,
    fromValue: string,
    toValue: string,
    preservePath = false,
  ): Promise<void> {
    const from = preservePath ? resolve(fromValue) : await canonicalPath(fromValue);
    const to = preservePath ? resolve(toValue) : await canonicalPath(toValue);
    if (!from || !to) throw new Error("Both workspace paths are required");
    // The source directory may already have been renamed by the caller.
    const source = join(await realpath(dirname(from)).catch(() => dirname(from)), basename(from));
    const destination = join(await realpath(dirname(to)).catch(() => dirname(to)), basename(to));
    return this.moveStoredLocation({ projectId, from, to, source, destination });
  }

  async moveCanonicalLocation(
    projectId: string,
    source: string,
    destination: string,
    name?: string,
  ): Promise<void> {
    return this.moveStoredLocation({
      projectId,
      from: source,
      to: destination,
      source,
      destination,
      name,
    });
  }

  private async moveStoredLocation({
    projectId,
    from,
    to,
    source,
    destination,
    retire,
    retiredMetadata,
    name,
  }: {
    projectId: string;
    from: string;
    to: string;
    source: string;
    destination: string;
    retire?: boolean;
    retiredMetadata?: string;
    name?: string;
  }): Promise<void> {
    const sourceMetadata = retiredMetadata ?? workspaceStateRoot(source);
    const destinationMetadata = workspaceStateRoot(destination);
    await this.store.batch([
      {
        sql: "UPDATE project_locations SET canonical_path = ?, missing_since = NULL WHERE canonical_path = ? AND project_id = ?",
        params: [to, from, projectId],
        expectedChanges: 1,
      },
      {
        sql: `UPDATE jobs SET workspace_path = ?,
                execution_cwd = CASE
                  WHEN execution_cwd IS NULL THEN NULL
                  WHEN execution_cwd = ? THEN ?
                  WHEN substr(execution_cwd, 1, length(?) + 1) = ? || ? THEN ? || substr(execution_cwd, length(?) + 1)
                  ELSE execution_cwd
                END,
                updated_at = ?
              WHERE project_id = ? AND workspace_path = ?`,
        params: [
          to,
          from,
          to,
          from,
          from,
          process.platform === "win32" ? "\\" : "/",
          to,
          from,
          Date.now(),
          projectId,
          from,
        ],
      },
      { sql: "PRAGMA defer_foreign_keys = ON" },
      ...[
        "core_sessions",
        "workspace_environment_bindings",
        "session_streams",
        "turn_artifacts",
        "turn_lifecycles",
        "session_turn_counters",
        "session_queue_state",
        "session_queue_entries",
        "session_titles",
        "prompt_delivery_receipts",
        "steer_delivery_receipts",
      ].map((table) => ({
        sql: `UPDATE ${table} SET workspace_path = ? WHERE workspace_path = ?`,
        params: [destination, source],
      })),
      {
        // Both workspace-local and relocated transcript paths move on rename.
        sql: `UPDATE session_registry SET workspace_path = ?, target = CASE
                WHEN substr(target, 1, length(?) + 1) = ? || ?
                  THEN ? || substr(target, length(?) + 1)
                WHEN substr(target, 1, length(?) + 1) = ? || ?
                  THEN ? || substr(target, length(?) + 1)
                ELSE target END
              WHERE workspace_path = ?`,
        params: [
          destination,
          source,
          source,
          sep,
          destination,
          source,
          sourceMetadata,
          sourceMetadata,
          sep,
          destinationMetadata,
          sourceMetadata,
          source,
        ],
      },
      ...(retire
        ? [
            {
              sql: "DELETE FROM workspace_environment_bindings WHERE workspace_path = ?",
              params: [destination],
            },
            {
              sql: "DELETE FROM project_locations WHERE canonical_path = ? AND project_id = ?",
              params: [to, projectId],
            },
          ]
        : []),
      {
        sql: "UPDATE projects SET name = COALESCE(?, name), updated_at = ?, last_seen_at = ? WHERE project_id = ?",
        params: [name ?? null, Date.now(), Date.now(), projectId],
      },
    ]);
  }

  async moveOutcome(
    projectId: string,
    source: string,
    destination: string,
  ): Promise<"source" | "destination"> {
    const locations = await this.store.readAfterWrites<{
      canonical_path: string;
      project_id: string;
    }>("SELECT canonical_path, project_id FROM project_locations WHERE canonical_path IN (?, ?)", [
      source,
      destination,
    ]);
    const atSource = locations.some(
      (location) => location.project_id === projectId && location.canonical_path === source,
    );
    const atDestination = locations.some(
      (location) => location.project_id === projectId && location.canonical_path === destination,
    );
    if (atSource !== atDestination) return atSource ? "source" : "destination";
    throw new Error("Workspace move outcome cannot be established from the registered paths");
  }

  assertNotRetiring(path: string): Promise<void> {
    return assertWorkspaceNotRetiring(this.store, path);
  }

  async beginRetirement(projectId: string, path: string): Promise<void> {
    await this.store.run(
      `INSERT INTO workspace_retirements (workspace_path, project_id, token, metadata_key)
       SELECT canonical_path, project_id, ?, ? FROM project_locations
        WHERE canonical_path = ? AND project_id = ?
       ON CONFLICT(workspace_path) DO NOTHING`,
      [randomUUID(), basename(workspaceStateRoot(path)), path, projectId],
    );
  }

  async getRetirement(path: string): Promise<WorkspaceRetirement | null> {
    const [intent] = await this.store.readAfterWrites<WorkspaceRetirement>(
      `SELECT r.workspace_path, r.project_id, r.token, r.metadata_key,
              NOT EXISTS (SELECT 1 FROM project_locations l
                          WHERE l.canonical_path = r.workspace_path AND l.project_id = r.project_id) AS retired
       FROM workspace_retirements r WHERE ${retirementPathMatch}`,
      [path],
    );
    return intent ?? null;
  }

  async retireLocation(intent: WorkspaceRetirement): Promise<void> {
    const {
      project_id: projectId,
      workspace_path: path,
      token,
      metadata_key: metadataKey,
    } = intent;
    const destination = configPath(join("retired-workspaces", token));
    await this.moveStoredLocation({
      projectId,
      from: path,
      to: destination,
      source: path,
      destination,
      retire: true,
      retiredMetadata: configPath(join("workspaces", metadataKey)),
    });
  }

  async finishRetirement(path: string, token: string): Promise<void> {
    await this.store.run(
      "DELETE FROM workspace_retirements WHERE workspace_path = ? AND token = ?",
      [path, token],
    );
  }

  async markMissing(pathValue: string, missingAt = Date.now()): Promise<void> {
    const path = await canonicalPath(pathValue);
    await this.store.run(
      "UPDATE project_locations SET missing_since = COALESCE(missing_since, ?), last_seen_at = ? WHERE canonical_path = ?",
      [missingAt, missingAt, path],
    );
  }
}

interface WorkspaceRow {
  project_id: string;
  name: string;
  manifest_version: number;
  canonical_path: string;
  is_managed: number;
  is_pinned: number;
  last_opened_at: number | null;
  last_seen_at: number;
  missing_since: number | null;
}

function toLocation(row: WorkspaceRow): WorkspaceLocation {
  return {
    project_id: row.project_id,
    name: row.name,
    manifest_version: Number(row.manifest_version),
    canonical_path: row.canonical_path,
    path: row.canonical_path,
    is_managed: row.is_managed === 1,
    is_pinned: row.is_pinned === 1,
    last_opened_at: iso(row.last_opened_at),
    last_seen_at: iso(row.last_seen_at)!,
    missing_since: iso(row.missing_since),
  };
}

async function canonicalPath(value: string): Promise<string> {
  if (!value) return "";
  const resolved = resolve(value);
  return realpath(resolved).catch(() => resolved);
}

function timestamp(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function iso(value: number | null | undefined): string | null {
  return value === null || value === undefined ? null : new Date(Number(value)).toISOString();
}

function missingWorkspaceManifest(path: string) {
  const id = `project_missing_${createHash("sha256").update(path).digest("hex").slice(0, 24)}`;
  const now = new Date(0).toISOString();
  return {
    id,
    name: basename(path) || "Untitled project",
    version: 1,
    created_at: now,
    updated_at: now,
  };
}
