import type {
  EnvironmentRevision,
  EnvironmentStatus,
  EnvironmentLanguage,
} from "../../../runtime/workspace/environment-registry.js";
import { configPath } from "../../persistence.js";
import { SqliteStateStore } from "../state-store.js";

export class EnvironmentRepository {
  constructor(private readonly store?: SqliteStateStore) {}

  private async usingStore<T>(run: (store: SqliteStateStore) => Promise<T>): Promise<T> {
    if (this.store) return run(this.store);
    const store = new SqliteStateStore({ path: configPath("state.sqlite") });
    try {
      await store.start();
      return await run(store);
    } finally {
      await store.close();
    }
  }

  async list(): Promise<EnvironmentRevision[]> {
    const rows = await this.usingStore((store) =>
      store.all<EnvironmentRow>("SELECT * FROM environment_revisions ORDER BY created_at DESC"),
    );
    return rows.map(toRevision);
  }

  async get(revisionId: string): Promise<EnvironmentRevision | null> {
    const row = await this.usingStore((store) =>
      store.get<EnvironmentRow>("SELECT * FROM environment_revisions WHERE revision_id = ?", [
        revisionId,
      ]),
    );
    return row ? toRevision(row) : null;
  }

  async findReady(revisionId: string): Promise<EnvironmentRevision | null> {
    const row = await this.usingStore((store) =>
      store.get<EnvironmentRow>(
        "SELECT * FROM environment_revisions WHERE revision_id = ? AND status = 'ready'",
        [revisionId],
      ),
    );
    return row ? toRevision(row) : null;
  }

  async upsert(revision: EnvironmentRevision): Promise<EnvironmentRevision> {
    const now = Date.now();
    const row = await this.usingStore((store) =>
      store.get<EnvironmentRow>(
        `INSERT INTO environment_revisions
        (revision_id, environment_id, name, display_name, language, status, prefix, packages_json, platform, supersedes_revision_id, failure_json, created_at, updated_at, package_state_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        updated_at = excluded.updated_at
       RETURNING *`,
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
        ],
      ),
    );
    return toRevision(row!);
  }

  async updateStatus(
    revisionId: string,
    status: EnvironmentStatus,
    failure?: EnvironmentRevision["failure"],
  ): Promise<EnvironmentRevision | null> {
    const row = await this.usingStore((store) =>
      store.get<EnvironmentRow>(
        "UPDATE environment_revisions SET status = ?, failure_json = ?, updated_at = ? WHERE revision_id = ? RETURNING *",
        [status, failure ? JSON.stringify(failure) : null, Date.now(), revisionId],
      ),
    );
    return row ? toRevision(row) : null;
  }

  async remove(revisionId: string): Promise<boolean> {
    const result = await this.usingStore((store) =>
      store.run("DELETE FROM environment_revisions WHERE revision_id = ?", [revisionId]),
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
