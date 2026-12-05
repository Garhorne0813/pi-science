import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Migration } from "./protocol.js";

const migrationFiles = [
  {
    version: 1,
    name: "0001_initial.sql",
    url: new URL("./migrations/0001_initial.sql", import.meta.url),
  },
  {
    version: 2,
    name: "0002_mcp_connectors.sql",
    url: new URL("./migrations/0002_mcp_connectors.sql", import.meta.url),
  },
  {
    version: 3,
    name: "0003_global_mcp_settings.sql",
    url: new URL("./migrations/0003_global_mcp_settings.sql", import.meta.url),
  },
  {
    version: 4,
    name: "0004_project_mcp_tool_grants.sql",
    url: new URL("./migrations/0004_project_mcp_tool_grants.sql", import.meta.url),
  },
  {
    version: 5,
    name: "0005_unified_memory.sql",
    url: new URL("./migrations/0005_unified_memory.sql", import.meta.url),
  },
  {
    version: 6,
    name: "0006_memory_run_usage.sql",
    url: new URL("./migrations/0006_memory_run_usage.sql", import.meta.url),
  },
  {
    version: 7,
    name: "0007_memory_recovery.sql",
    url: new URL("./migrations/0007_memory_recovery.sql", import.meta.url),
  },
  {
    version: 8,
    name: "0008_execution_records.sql",
    url: new URL("./migrations/0008_execution_records.sql", import.meta.url),
  },
  {
    version: 9,
    name: "0009_execution_session_index.sql",
    url: new URL("./migrations/0009_execution_session_index.sql", import.meta.url),
  },
  {
    version: 10,
    name: "0010_environment_package_state.sql",
    url: new URL("./migrations/0010_environment_package_state.sql", import.meta.url),
  },
  {
    version: 11,
    name: "0011_proactive_memory.sql",
    url: new URL("./migrations/0011_proactive_memory.sql", import.meta.url),
  },
  {
    version: 12,
    name: "0012_session_queue.sql",
    url: new URL("./migrations/0012_session_queue.sql", import.meta.url),
  },
  {
    version: 13,
    name: "0013_session_titles.sql",
    url: new URL("./migrations/0013_session_titles.sql", import.meta.url),
  },
  {
    version: 14,
    name: "0014_session_registry_delivery.sql",
    url: new URL("./migrations/0014_session_registry_delivery.sql", import.meta.url),
  },
  {
    version: 15,
    name: "0015_core_sessions.sql",
    url: new URL("./migrations/0015_core_sessions.sql", import.meta.url),
  },
  {
    version: 16,
    name: "0016_events_and_turn_artifacts.sql",
    url: new URL("./migrations/0016_events_and_turn_artifacts.sql", import.meta.url),
  },
  {
    version: 17,
    name: "0017_application_state.sql",
    url: new URL("./migrations/0017_application_state.sql", import.meta.url),
  },
  {
    version: 18,
    name: "0018_session_create_receipts.sql",
    url: new URL("./migrations/0018_session_create_receipts.sql", import.meta.url),
  },
  {
    version: 19,
    name: "0019_session_creation_state.sql",
    url: new URL("./migrations/0019_session_creation_state.sql", import.meta.url),
  },
  {
    version: 20,
    name: "0020_workspace_retirements.sql",
    url: new URL("./migrations/0020_workspace_retirements.sql", import.meta.url),
  },
  {
    version: 21,
    name: "0021_core_commit_replay_sync.sql",
    url: new URL("./migrations/0021_core_commit_replay_sync.sql", import.meta.url),
  },
] as const;

export async function loadMigrations(): Promise<Migration[]> {
  const migrations = await Promise.all(
    migrationFiles.map(async (entry) => {
      const sql = await readFile(entry.url, "utf8");
      return {
        version: entry.version,
        name: entry.name,
        sql,
        checksum: checksum(sql),
      } satisfies Migration;
    }),
  );
  validateMigrations(migrations);
  return migrations;
}

export function validateMigrations(migrations: readonly Migration[]): void {
  let previous = 0;
  const versions = new Set<number>();
  const names = new Set<string>();
  for (const migration of migrations) {
    if (
      !Number.isInteger(migration.version) ||
      migration.version <= previous ||
      versions.has(migration.version)
    ) {
      throw new Error(
        `SQLite migrations must have strictly increasing unique versions: ${migration.version}`,
      );
    }
    if (!migration.name || names.has(migration.name))
      throw new Error(`Duplicate SQLite migration name: ${migration.name}`);
    if (!migration.sql.trim()) throw new Error(`SQLite migration is empty: ${migration.name}`);
    if (!/^[0-9a-f]{64}$/.test(migration.checksum))
      throw new Error(`Invalid SQLite migration checksum: ${migration.name}`);
    previous = migration.version;
    versions.add(migration.version);
    names.add(migration.name);
  }
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

export function migrationAssetNames(): string[] {
  return migrationFiles.map((entry) => basename(entry.url.pathname));
}
