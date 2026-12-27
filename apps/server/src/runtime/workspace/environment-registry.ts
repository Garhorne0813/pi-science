import { join } from "node:path";
import {
  configPath,
  readJson,
  withFileWriteLock,
  writeJsonAtomic,
} from "../../storage/persistence.js";
import type { EnvironmentRepository } from "../../storage/sqlite/repositories/environment-repository.js";
import type { PythonWheelArtifact } from "../sandbox/python-wheel-install.js";

export type EnvironmentLanguage = "python" | "r";
export type EnvironmentStatus = "creating" | "ready" | "failed" | "archived";

export interface EnvironmentRevision {
  environment_id: string;
  revision_id: string;
  name: string;
  display_name: string;
  language: EnvironmentLanguage;
  status: EnvironmentStatus;
  prefix: string;
  packages: string[];
  platform: string;
  created_at: string;
  supersedes_revision_id?: string;
  /** Versioned content fingerprints of package metadata; detects out-of-band prefix mutation (e.g. direct pip install). */
  integrity_snapshot?: string[];
  pip_packages?: string[];
  resolved_python_packages?: string[];
  pip_wheels?: PythonWheelArtifact[];
  build_owner_pid?: number;
  failure?: { stage: string; message: string };
}

interface EnvironmentRegistry {
  schema_version: 1;
  revisions: EnvironmentRevision[];
}
function registryPath(): string {
  return configPath(join("environments", "registry.json"));
}

/** Uses the store supplied by the application, with the existing local registry for standalone runs. */
export class EnvironmentRevisionRegistry {
  constructor(private readonly repository?: EnvironmentRepository) {}

  async list(): Promise<EnvironmentRevision[]> {
    if (this.repository) return this.repository.list();
    return this.readLegacy();
  }

  async upsert(revision: EnvironmentRevision): Promise<void> {
    if (this.repository) {
      await this.repository.upsert(revision);
      return;
    }
    await this.updateLegacy((revisions) => [
      ...revisions.filter((item) => item.revision_id !== revision.revision_id),
      revision,
    ]);
  }

  async remove(revisionId: string): Promise<void> {
    if (this.repository) {
      await this.repository.remove(revisionId);
      return;
    }
    await this.updateLegacy((revisions) =>
      revisions.filter((item) => item.revision_id !== revisionId),
    );
  }

  private async readLegacy(path = registryPath()): Promise<EnvironmentRevision[]> {
    const value = await readJson<EnvironmentRegistry>(path, { schema_version: 1, revisions: [] });
    return value.schema_version === 1 && Array.isArray(value.revisions) ? value.revisions : [];
  }

  private async updateLegacy(
    update: (revisions: EnvironmentRevision[]) => EnvironmentRevision[],
  ): Promise<void> {
    const path = registryPath();
    await withFileWriteLock(path, async () => {
      await writeJsonAtomic(path, {
        schema_version: 1,
        revisions: update(await this.readLegacy(path)),
      } satisfies EnvironmentRegistry);
    });
  }
}
