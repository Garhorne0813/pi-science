import { workspaceIdentity } from "../../../support/workspace-identity.js";
import type {
  EnvironmentRevision,
  EnvironmentStatus,
  EnvironmentLanguage,
  ProjectEnvironmentBinding,
} from "../../../runtime/workspace/workspace-environment.js";
import type { SqliteStateStore } from "../state-store.js";

export class EnvironmentRepository {
  constructor(private readonly store: SqliteStateStore) {}

  async binding(cwd: string): Promise<ProjectEnvironmentBinding | null> {
    const bound = await this.store.get<Omit<ProjectEnvironmentBinding, "schema_version">>(
      `SELECT environment_id, revision_id, bound_at
         FROM workspace_environment_bindings WHERE workspace_path = ?`,
      [workspaceIdentity(cwd)],
    );
    return bound ? { schema_version: 1, ...bound } : null;
  }

  async bind(cwd: string, revision: EnvironmentRevision): Promise<void> {
    const result = await this.store.run(
      `INSERT INTO workspace_environment_bindings (workspace_path, environment_id, revision_id, bound_at)
       SELECT ?, environment_id, revision_id, ?
         FROM environment_revisions
        WHERE revision_id = ? AND environment_id = ? AND prefix = ? AND status = 'ready'
          AND NOT EXISTS (SELECT 1 FROM environment_revision_deletions WHERE revision_id = environment_revisions.revision_id)
       ON CONFLICT(workspace_path) DO UPDATE SET
         environment_id = excluded.environment_id, revision_id = excluded.revision_id,
         bound_at = excluded.bound_at, revision = workspace_environment_bindings.revision + 1`,
      [
        workspaceIdentity(cwd),
        new Date().toISOString(),
        revision.revision_id,
        revision.environment_id,
        revision.prefix,
      ],
    );
    if (!result.changes)
      throw new Error(`Ready environment revision not found: ${revision.revision_id}`);
  }

  async reserveDeletion(revisionId: string, prefix: string): Promise<boolean> {
    const result = await this.store.run(
      `INSERT INTO environment_revision_deletions (revision_id)
       SELECT revision_id FROM environment_revisions
        WHERE revision_id = ? AND prefix = ? AND status IN ('archived', 'failed')
          AND NOT EXISTS (SELECT 1 FROM workspace_environment_bindings WHERE revision_id = environment_revisions.revision_id)
       ON CONFLICT(revision_id) DO UPDATE SET revision_id = excluded.revision_id`,
      [revisionId, prefix],
    );
    return result.changes > 0;
  }

  async list(): Promise<EnvironmentRevision[]> {
    const rows = await this.store.all<EnvironmentRow>(
      "SELECT * FROM environment_revisions ORDER BY created_at DESC",
    );
    return rows.map(toRevision);
  }

  async get(revisionId: string): Promise<EnvironmentRevision | null> {
    const row = await this.store.get<EnvironmentRow>(
      "SELECT * FROM environment_revisions WHERE revision_id = ?",
      [revisionId],
    );
    return row ? toRevision(row) : null;
  }

  async findReady(revisionId: string): Promise<EnvironmentRevision | null> {
    const row = await this.store.get<EnvironmentRow>(
      "SELECT * FROM environment_revisions WHERE revision_id = ? AND status = 'ready'",
      [revisionId],
    );
    return row ? toRevision(row) : null;
  }

  async upsert(revision: EnvironmentRevision): Promise<EnvironmentRevision> {
    const now = Date.now();
    const result = await this.store.run(
      `INSERT INTO environment_revisions
        (revision_id, environment_id, name, display_name, language, status, prefix, packages_json, platform, supersedes_revision_id, failure_json, created_at, updated_at, package_state_json)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM environment_revision_deletions WHERE revision_id = ?)
       ON CONFLICT(revision_id) DO UPDATE SET
        environment_id = excluded.environment_id,
        name = excluded.name,
        display_name = excluded.display_name,
        language = excluded.language,
        status = excluded.status,
        prefix = excluded.prefix,
        packages_json = excluded.packages_json,
        package_state_json = excluded.package_state_json,
        platform = excluded.platform,
        supersedes_revision_id = excluded.supersedes_revision_id,
        failure_json = excluded.failure_json,
        updated_at = excluded.updated_at`,
      [
        revision.revision_id,
        revision.environment_id,
        revision.name,
        revision.display_name,
        revision.language,
        revision.status,
        revision.prefix,
        JSON.stringify(revision.packages),
        revision.platform,
        revision.supersedes_revision_id ?? null,
        revision.failure ? JSON.stringify(revision.failure) : null,
        timestamp(revision.created_at) ?? now,
        now,
        JSON.stringify({
          pip_packages: revision.pip_packages,
          resolved_python_packages: revision.resolved_python_packages,
          integrity_snapshot: revision.integrity_snapshot,
          pip_wheels: revision.pip_wheels,
          build_owner_pid: revision.build_owner_pid,
        }),
        revision.revision_id,
      ],
    );
    if (!result.changes) throw new Error("Environment revision is pending deletion");
    return (await this.get(revision.revision_id))!;
  }

  async updateStatus(
    revisionId: string,
    status: EnvironmentStatus,
    failure?: EnvironmentRevision["failure"],
  ): Promise<EnvironmentRevision | null> {
    const result = await this.store.run(
      "UPDATE environment_revisions SET status = ?, failure_json = ?, updated_at = ? WHERE revision_id = ? AND revision_id NOT IN (SELECT revision_id FROM environment_revision_deletions)",
      [status, failure ? JSON.stringify(failure) : null, Date.now(), revisionId],
    );
    if (Number(result.changes) === 0) return null;
    return this.get(revisionId);
  }

  async finishDeletion(revisionId: string): Promise<boolean> {
    const result = await this.store.run(
      "DELETE FROM environment_revisions WHERE revision_id = ? AND revision_id IN (SELECT revision_id FROM environment_revision_deletions)",
      [revisionId],
    );
    return Number(result.changes) > 0;
  }
}

interface EnvironmentRow {
  revision_id: string;
  environment_id: string;
  name: string;
  display_name: string;
  language: EnvironmentLanguage;
  status: EnvironmentStatus;
  prefix: string;
  packages_json: string;
  package_state_json: string | null;
  platform: string;
  supersedes_revision_id: string | null;
  failure_json: string | null;
  created_at: number;
}

function toRevision(row: EnvironmentRow): EnvironmentRevision {
  const packages = parseJson<unknown>(row.packages_json, []);
  const packageState = parseJson<Partial<
    Pick<
      EnvironmentRevision,
      | "pip_packages"
      | "resolved_python_packages"
      | "integrity_snapshot"
      | "pip_wheels"
      | "build_owner_pid"
    >
  > | null>(row.package_state_json, null);
  const failure = parseJson<EnvironmentRevision["failure"] | null>(row.failure_json, null);
  return {
    environment_id: row.environment_id,
    revision_id: row.revision_id,
    name: row.name,
    display_name: row.display_name,
    language: row.language,
    status: row.status,
    prefix: row.prefix,
    packages: Array.isArray(packages)
      ? packages.filter((item): item is string => typeof item === "string")
      : [],
    ...(packageState?.pip_packages ? { pip_packages: packageState.pip_packages } : {}),
    ...(packageState?.resolved_python_packages
      ? { resolved_python_packages: packageState.resolved_python_packages }
      : {}),
    ...(packageState?.build_owner_pid ? { build_owner_pid: packageState.build_owner_pid } : {}),
    ...(packageState?.pip_wheels ? { pip_wheels: packageState.pip_wheels } : {}),
    ...(packageState?.integrity_snapshot
      ? { integrity_snapshot: packageState.integrity_snapshot }
      : {}),
    platform: row.platform,
    created_at: new Date(Number(row.created_at)).toISOString(),
    ...(row.supersedes_revision_id ? { supersedes_revision_id: row.supersedes_revision_id } : {}),
    ...(failure ? { failure } : {}),
  };
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function timestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
