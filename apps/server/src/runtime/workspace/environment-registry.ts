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
