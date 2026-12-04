import { spawn, spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import {
  configPath,
  metadataRoot,
  readJson,
  withFileWriteLock,
  withWorkspaceWriteLock,
  writeJsonAtomic,
} from "../../storage/persistence.js";
import type { EnvironmentRepository } from "../../storage/sqlite/repositories/environment-repository.js";
import { operatorFetch } from "../../network/operator-fetch.js";
import { runEnvironmentProcess } from "../sandbox/environment-process.js";
import {
  installPythonWheels,
  resolvedPythonPackages,
  type PythonWheelArtifact,
} from "../sandbox/python-wheel-install.js";
import { readCondaExplicit } from "./conda-explicit.js";
import { normalizePythonPackageSpecs } from "./python-package-spec.js";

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
export interface ProjectEnvironmentBinding {
  schema_version: 1;
  environment_id: string;
  revision_id: string;
  bound_at: string;
}

export interface WorkspaceEnvironmentStatus {
  ready: boolean;
  workspace: string;
  prefix: string;
  python: string;
  pip: string;
  r?: string;
  environment_id?: string;
  revision_id?: string;
  display_name?: string;
  packages?: string[];
  pip_packages?: string[];
  manager?: "micromamba";
  npm: { local_prefix: string; global_prefix: string; cache: string };
  error?: string;
}

export interface NodeWorkspaceStatus {
  workspace: string;
  node_version: string | null;
  package_managers: { npm: boolean; pnpm: boolean; yarn: boolean; bun: boolean };
  lockfile: { exists: boolean; name: string | null };
  node_modules_exists: boolean;
  install_needed: boolean;
  tooling: {
    npm_prefix: string;
    npm_cache: string;
    pnpm_home: string;
    corepack_home: string;
    npm_prefix_size: number | null;
    npm_cache_size: number | null;
    pnpm_home_size: number | null;
    corepack_home_size: number | null;
  };
}

export interface CreateEnvironmentInput {
  name: string;
  display_name?: string;
  language?: EnvironmentLanguage;
  packages?: string[];
  preset?: EnvironmentPresetId;
  supersedes_revision_id?: string;
}

export interface EnvironmentPreset {
  id: EnvironmentPresetId;
  name: string;
  language: EnvironmentLanguage;
  packages: string[];
}

const DEFAULT_ENVIRONMENT_ID = "env_python_standard";
// New workspaces must be able to run scientific code out of the box, so the
// default package set equals the python-science preset (shared constant) and
// the R default mirrors the pre-refactor conda layout that r-irkernel needs.
const PYTHON_SCIENCE_PACKAGES = [
  "python=3.12",
  "pip",
  "ipykernel",
  "numpy",
  "pandas",
  "scipy",
  "matplotlib",
  "seaborn",
];
export const DEFAULT_PACKAGES = PYTHON_SCIENCE_PACKAGES;
export const DEFAULT_R_PACKAGES = [
  "python=3.12",
  "pip",
  "ipykernel",
  "r-base=4.4",
  "r-irkernel",
  "r-tidyverse",
  "r-ggplot2",
];

export const ENVIRONMENT_PRESETS = {
  "python-minimal": {
    name: "Python Minimal",
    language: "python",
    packages: ["python=3.12", "pip"],
  },
  "python-data": {
    name: "Python Data",
    language: "python",
    packages: ["python=3.12", "pip", "numpy", "pandas", "matplotlib"],
  },
  "python-science": {
    name: "Python Science",
    language: "python",
    packages: PYTHON_SCIENCE_PACKAGES,
  },
  "r-minimal": { name: "R Minimal", language: "r", packages: ["r-base=4.4"] },
} as const;

export type EnvironmentPresetId = keyof typeof ENVIRONMENT_PRESETS;

const MICROMAMBA_VERSION = "2.5.0-2";
const MICROMAMBA_DOWNLOAD_ATTEMPTS = 3;
const MICROMAMBA_RETRY_DELAY_MS = 500;
const DEFAULT_ENVIRONMENT_PROVISION_TIMEOUT_MS = 21 * 60_000;
const MICROMAMBA_SHA256: Record<string, string> = {
  "linux-64": "c04571cfb0750e5432d530a3068b8fcd232ebed3133358e056e59a90b9852b00",
  "linux-aarch64": "a64db0d7a82107c8d64357cf035fb8f9dbbe2fc48f48b302cbc8ba1590974e20",
  "osx-arm64": "22953898e3cfd63c680d696a204c7858ce7f10a10c271bda7e6defd63370ee41",
  "osx-64": "d6542ddf80e0b81b8538f811dd64ad5804373206bc0128cbc4a8833efe67547b",
};

export function micromambaDownloadUrl(platform: string): string {
  return `https://github.com/mamba-org/micromamba-releases/releases/download/${MICROMAMBA_VERSION}/micromamba-${platform}`;
}

/**
 * Micromamba layouts on Windows are not uniform: some builds place Python in
 * Scripts, while others put python.exe directly under the environment prefix.
 * Prefer the conventional Scripts location, but keep the prefix-root layout
 * usable for health checks, kernels, jobs, and child-process PATH setup.
 */
export function environmentPythonExecutable(
  prefix: string,
  platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string {
  if (platform !== "win32") return join(prefix, "bin", "python");
  const scriptsPython = join(prefix, "Scripts", "python.exe");
  return exists(scriptsPython) ? scriptsPython : join(prefix, "python.exe");
}

function environmentProvisionTimeoutMs(): number {
  const configured = Number(process.env.PI_SCIENCE_ENVIRONMENT_PROVISION_TIMEOUT_MS ?? 0);
  return configured > 0 ? configured : DEFAULT_ENVIRONMENT_PROVISION_TIMEOUT_MS;
}

function withOperationTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolveOperation, rejectOperation) => {
    const timer = setTimeout(
      () =>
        rejectOperation(
          Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), {
            code: "environment_provision_timeout",
          }),
        ),
      timeoutMs,
    );
    operation.then(resolveOperation, rejectOperation).finally(() => clearTimeout(timer));
  });
}

function environmentPaths(prefix: string, platform = process.platform) {
  const bin = platform === "win32" ? join(prefix, "Scripts") : join(prefix, "bin");
  return {
    virtualEnv: prefix,
    bin,
    python: environmentPythonExecutable(prefix, platform),
    pip: join(bin, platform === "win32" ? "pip.exe" : "pip"),
  };
}

function environmentExecutable(
  prefix: string,
  language: EnvironmentLanguage,
  platform = process.platform,
): string {
  const paths = environmentPaths(prefix, platform);
  return language === "r"
    ? join(paths.bin, platform === "win32" ? "Rscript.exe" : "Rscript")
    : paths.python;
}

function nodeToolsRoot(workspace: string): string {
  return join(metadataRoot(workspace), "node-tools");
}

function npmGlobalPrefixFor(workspace: string): string {
  return join(nodeToolsRoot(workspace), "npm");
}

function pnpmHomeFor(workspace: string): string {
  return join(nodeToolsRoot(workspace), "pnpm");
}

function corepackHomeFor(workspace: string): string {
  return join(metadataRoot(workspace), "cache", "corepack");
}

function commandAvailable(command: string): boolean {
  try {
    const result = spawnSync(command, ["--version"], { stdio: "ignore" });
    return result.error === undefined && result.status !== null;
  } catch {
    return false;
  }
}

async function dirSize(target: string): Promise<number | null> {
  try {
    const info = await stat(target);
    if (!info.isDirectory()) return null;
    let total = 0;
    const stack = [target];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        try {
          const entryInfo = await stat(full);
          if (entryInfo.isDirectory()) stack.push(full);
          else total += entryInfo.size;
        } catch {
          /* skip unreadable entries */
        }
      }
    }
    return total;
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

const INTEGRITY_SNAPSHOT_VERSION = "v2";

async function fileDigest(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function directoryDigest(root: string): Promise<string> {
  const digest = createHash("sha256");
  const walk = async (directory: string, relativeRoot = ""): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      digest.update(`unreadable:${relativeRoot}\n`);
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = relativeRoot ? `${relativeRoot}/${entry.name}` : entry.name;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        digest.update(`directory:${relativePath}\n`);
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        digest.update(`file:${relativePath}\n`);
        try {
          digest.update(await readFile(fullPath));
        } catch {
          digest.update("unreadable");
        }
        digest.update("\n");
      }
    }
  };
  await walk(root);
  return digest.digest("hex");
}

/** Legacy name-only snapshot used by revisions written before v2 content fingerprints. */
async function legacyIntegritySnapshot(prefix: string): Promise<string[]> {
  const parts: string[] = [];
  try {
    parts.push(
      ...(await readdir(join(prefix, "conda-meta")))
        .filter((name) => name.endsWith(".json"))
        .sort(),
    );
  } catch {
    /* not a conda prefix */
  }
  try {
    const libDir = process.platform === "win32" ? join(prefix, "Lib") : join(prefix, "lib");
    const pythonLib = (await readdir(libDir)).find((name) => /^python3\.\d+$/.test(name));
    if (pythonLib)
      parts.push(
        ...(await readdir(join(libDir, pythonLib, "site-packages")))
          .filter((name) => name.endsWith(".dist-info"))
          .sort(),
      );
  } catch {
    /* no Python site-packages */
  }
  try {
    parts.push(...(await readdir(join(prefix, "library"))).sort());
  } catch {
    /* no R library */
  }
  return parts;
}

/** Content fingerprint of package manifests without invoking a package manager.
 * Conda metadata and Python dist-info are small and are hashed in full. R
 * package names plus DESCRIPTION files cover the package inventory and its
 * declared metadata without hashing an entire R library on every status call. */
async function integritySnapshot(prefix: string): Promise<string[]> {
  const parts: string[] = [];
  try {
    const root = join(prefix, "conda-meta");
    for (const name of (await readdir(root)).filter((item) => item.endsWith(".json")).sort()) {
      parts.push(
        `${INTEGRITY_SNAPSHOT_VERSION}:conda-meta/${name}:${await fileDigest(join(root, name))}`,
      );
    }
  } catch {
    /* not a conda prefix */
  }

  try {
    const libDir = process.platform === "win32" ? join(prefix, "Lib") : join(prefix, "lib");
    const pythonLib = (await readdir(libDir)).find((name) => /^python3\.\d+$/.test(name));
    if (pythonLib) {
      const root = join(libDir, pythonLib, "site-packages");
      for (const name of (await readdir(root))
        .filter((item) => item.endsWith(".dist-info"))
        .sort()) {
        parts.push(
          `${INTEGRITY_SNAPSHOT_VERSION}:python-dist-info/${name}:${await directoryDigest(join(root, name))}`,
        );
      }
    }
  } catch {
    /* no Python site-packages */
  }

  const rLibraryRoots = [
    ["library", join(prefix, "library")],
    ["lib-R-library", join(prefix, "lib", "R", "library")],
  ] as const;
  for (const [label, root] of rLibraryRoots) {
    try {
      for (const name of (await readdir(root)).sort()) {
        const packagePath = join(root, name);
        const packageInfo = await stat(packagePath).catch(() => null);
        if (!packageInfo) continue;
        if (!packageInfo.isDirectory()) {
          parts.push(
            `${INTEGRITY_SNAPSHOT_VERSION}:r-library/${label}/${name}:${await fileDigest(packagePath)}`,
          );
          continue;
        }
        const description = join(packagePath, "DESCRIPTION");
        const descriptionDigest = await fileDigest(description).catch(() => "missing");
        parts.push(`${INTEGRITY_SNAPSHOT_VERSION}:r-library/${label}/${name}:${descriptionDigest}`);
      }
    } catch {
      /* no R library */
    }
  }
  return parts.sort();
}

function isVersionedIntegritySnapshot(snapshot: readonly string[]): boolean {
  return (
    snapshot.length > 0 &&
    snapshot.every((item) => item.startsWith(`${INTEGRITY_SNAPSHOT_VERSION}:`))
  );
}

function snapshotDriftError(revisionId: string): string {
  return `Environment revision ${revisionId} was modified outside Pi-Science (for example by a direct pip install into the shared prefix). Roll back or create a new revision via the packages API instead of mutating the prefix.`;
}
function bindingPath(cwd: string): string {
  return join(metadataRoot(cwd), "environment.json");
}
function registryPath(): string {
  return configPath(join("environments", "registry.json"));
}
function environmentRoot(): string {
  return configPath(join("micromamba", "envs"));
}

function isInheritedRuntimeState(key: string): boolean {
  const normalized = key.toUpperCase();
  return (
    normalized === "VIRTUAL_ENV" ||
    normalized === "UV_PROJECT_ENVIRONMENT" ||
    normalized === "PIP_REQUIRE_VIRTUALENV" ||
    normalized === "PI_SCIENCE_PYTHON_EXECUTABLE" ||
    normalized === "PYTHONHOME" ||
    normalized === "PIP_PREFIX" ||
    normalized === "CONDA_DEFAULT_ENV" ||
    normalized === "CONDA_EXE" ||
    normalized === "CONDA_PYTHON_EXE" ||
    normalized === "CONDA_SHLVL" ||
    normalized === "CONDA_PROMPT_MODIFIER" ||
    normalized === "CONDARC" ||
    normalized === "CONDA_CHANNELS" ||
    normalized === "CONDA_DEFAULT_CHANNELS" ||
    normalized === "CONDA_SUBDIR" ||
    normalized === "CONDA_PKGS_DIRS" ||
    normalized === "CONDA_BLD_PATH" ||
    normalized === "MAMBA_ROOT_PREFIX" ||
    normalized === "MAMBA_EXE" ||
    normalized === "MAMBA_NO_RC" ||
    normalized === "MAMBARC" ||
    /^CONDA_PREFIX(?:_\d+)?$/.test(normalized)
  );
}

function safeName(value: string): string {
  const name = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!name || name.length > 64)
    throw new Error(
      "Environment name must contain 1-64 letters, digits, dots, dashes, or underscores",
    );
  return name;
}

function cleanPackageSpecs(packages: readonly string[]): string[] {
  const cleaned = [...new Set(packages.map((item) => item.trim()).filter(Boolean))];
  if (cleaned.some((item) => item.startsWith("-")))
    throw new Error("Package specs must not start with '-'");
  return cleaned;
}

export function defaultPythonExecutable(
  environment: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): string {
  return environment.PYTHON || (platform === "win32" ? "python" : "python3");
}

export function workspaceEnvironmentVariables(
  status: WorkspaceEnvironmentStatus,
  inherited: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): NodeJS.ProcessEnv {
  const paths = environmentPaths(status.prefix, platform);
  const npmGlobal = status.npm.global_prefix;
  const npmBin = platform === "win32" ? npmGlobal : join(npmGlobal, "bin");
  const pnpmHome = pnpmHomeFor(status.workspace);
  const corepackHome = corepackHomeFor(status.workspace);
  const inheritedPath =
    platform === "win32"
      ? (Object.entries(inherited).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "")
      : (inherited.PATH ?? "");
  const base = Object.fromEntries(
    Object.entries(inherited).filter(
      ([key]) => key.toLowerCase() !== "path" && !isInheritedRuntimeState(key),
    ),
  );
  return {
    ...base,
    PATH: [
      paths.bin,
      ...(platform === "win32" ? [status.prefix] : []),
      npmBin,
      pnpmHome,
      inheritedPath,
    ]
      .filter(Boolean)
      .join(platform === "win32" ? ";" : delimiter),
    CONDA_PREFIX: status.manager === "micromamba" ? status.prefix : undefined,
    PI_SCIENCE_ENVIRONMENT_ID: status.environment_id,
    PI_SCIENCE_ENVIRONMENT_REVISION_ID: status.revision_id,
    PI_SCIENCE_ENVIRONMENT_PREFIX: status.prefix,
    PYTHONNOUSERSITE: "1",
    PIP_USER: "0",
    npm_config_prefix: npmGlobal,
    NPM_CONFIG_PREFIX: npmGlobal,
    npm_config_cache: status.npm.cache,
    NPM_CONFIG_CACHE: status.npm.cache,
    npm_config_update_notifier: "false",
    PNPM_HOME: pnpmHome,
    COREPACK_HOME: corepackHome,
    PYTHONHOME: undefined,
    PIP_PREFIX: undefined,
  };
}

let testEnvironmentPrefix: Promise<string> | undefined;

export class WorkspaceEnvironmentService {
  private readonly provisioning = new Map<string, Promise<WorkspaceEnvironmentStatus>>();
  private readonly creating = new Map<string, Promise<EnvironmentRevision>>();

  constructor(
    private readonly micromambaExecutable = process.env.PI_SCIENCE_MICROMAMBA_EXECUTABLE ||
      "micromamba",
    private readonly environmentRepository?: EnvironmentRepository,
  ) {}

  async list(): Promise<EnvironmentRevision[]> {
    return (await this.registry()).revisions
      .slice()
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async deleteRevision(revisionId: string): Promise<EnvironmentRevision | null> {
    const revision = (await this.list()).find((item) => item.revision_id === revisionId);
    if (!revision) return null;
    if (revision.status !== "failed" && revision.status !== "archived") {
      throw Object.assign(
        new Error(`Only failed or archived environment revisions can be deleted: ${revisionId}`),
        { code: "environment_not_deletable" },
      );
    }
    const root = resolve(environmentRoot());
    const prefix = resolve(revision.prefix);
    if (!prefix.startsWith(`${root}${sep}`))
      throw new Error(`Environment prefix is outside the managed root: ${revision.prefix}`);
    if (
      this.environmentRepository &&
      !(await this.environmentRepository.reserveDeletion(revisionId, revision.prefix))
    )
      throw Object.assign(
        new Error(`Environment revision changed or is bound to a workspace: ${revisionId}`),
        {
          code: "environment_not_deletable",
        },
      );
    await rm(prefix, { recursive: true, force: true });
    if (this.environmentRepository) await this.environmentRepository.finishDeletion(revisionId);
    else {
      const path = registryPath();
      await withFileWriteLock(path, async () => {
        const registry = await this.registry();
        await writeJsonAtomic(path, {
          schema_version: 1,
          revisions: registry.revisions.filter((item) => item.revision_id !== revisionId),
        } satisfies EnvironmentRegistry);
      });
    }
    return revision;
  }

  listPresets(): EnvironmentPreset[] {
    return (Object.keys(ENVIRONMENT_PRESETS) as EnvironmentPresetId[]).map((id) => ({
      id,
      name: ENVIRONMENT_PRESETS[id].name,
      language: ENVIRONMENT_PRESETS[id].language,
      packages: [...ENVIRONMENT_PRESETS[id].packages],
    }));
  }

  async binding(cwdValue: string): Promise<ProjectEnvironmentBinding | null> {
    if (this.environmentRepository) return this.environmentRepository.binding(cwdValue);
    const value = await readJson<unknown>(bindingPath(cwdValue), null);
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    return row.schema_version === 1 &&
      typeof row.environment_id === "string" &&
      typeof row.revision_id === "string" &&
      typeof row.bound_at === "string"
      ? (row as unknown as ProjectEnvironmentBinding)
      : null;
  }

  async bind(cwdValue: string, revisionId: string): Promise<WorkspaceEnvironmentStatus> {
    const cwd = resolve(cwdValue);
    const revision = (await this.list()).find(
      (item) => item.revision_id === revisionId && item.status === "ready",
    );
    if (!revision) throw new Error(`Ready environment revision not found: ${revisionId}`);
    return withWorkspaceWriteLock(cwd, async () => {
      await this.verifyRevisionIntegrity(revision);
      return this.bindUnlocked(cwd, revision);
    });
  }

  async status(cwdValue: string): Promise<WorkspaceEnvironmentStatus> {
    const workspace = resolve(cwdValue);
    const binding = await this.binding(workspace);
    if (binding) {
      const revision = (await this.list()).find((item) => item.revision_id === binding.revision_id);
      if (!revision)
        return this.statusFor(workspace, environmentRoot(), "micromamba", {
          error: `Bound environment revision is missing: ${binding.revision_id}`,
        });
      const runtimeExecutable = environmentExecutable(revision.prefix, revision.language);
      let driftError: string | undefined;
      if (
        revision.status === "ready" &&
        revision.integrity_snapshot &&
        (await executable(runtimeExecutable))
      ) {
        const current = isVersionedIntegritySnapshot(revision.integrity_snapshot)
          ? await integritySnapshot(revision.prefix)
          : await legacyIntegritySnapshot(revision.prefix);
        if (current.join("\n") !== revision.integrity_snapshot.join("\n"))
          driftError = snapshotDriftError(revision.revision_id);
      }
      const ready =
        revision.status === "ready" && !driftError && (await executable(runtimeExecutable));
      return this.statusFor(workspace, revision.prefix, "micromamba", {
        ready,
        environment_id: revision.environment_id,
        revision_id: revision.revision_id,
        display_name: revision.display_name,
        packages: [...revision.packages],
        ...(revision.pip_packages ? { pip_packages: [...revision.pip_packages] } : {}),
        ...(!ready
          ? {
              error:
                driftError ??
                revision.failure?.message ??
                (revision.status === "ready"
                  ? `Environment executable is missing: ${runtimeExecutable}`
                  : `Environment is ${revision.status}`),
            }
          : {}),
      });
    }
    return this.statusFor(workspace, environmentRoot(), "micromamba", { ready: false });
  }

  async ensureMicromambaExecutable(): Promise<string> {
    return this.ensureMicromamba();
  }

  async ensure(cwdValue: string): Promise<WorkspaceEnvironmentStatus> {
    const cwd = resolve(cwdValue);
    let operation = this.provisioning.get(cwd);
    if (!operation) {
      operation = this.provision(cwd).finally(() => this.provisioning.delete(cwd));
      this.provisioning.set(cwd, operation);
    }
    return withOperationTimeout(
      operation,
      environmentProvisionTimeoutMs(),
      `Workspace environment provisioning for ${cwd}`,
    );
  }

  async nodeStatus(cwdValue: string): Promise<NodeWorkspaceStatus> {
    const workspace = resolve(cwdValue);
    const packageJson = join(workspace, "package.json");
    const packageJsonExists = await exists(packageJson);
    const lockfileCandidates = [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lockb",
      "bun.lock",
    ];
    let lockfile: { exists: boolean; name: string | null } = { exists: false, name: null };
    for (const name of lockfileCandidates) {
      if (await exists(join(workspace, name))) {
        lockfile = { exists: true, name };
        break;
      }
    }
    const nodeModules = join(workspace, "node_modules");
    const nodeModulesExists = await exists(nodeModules);
    const npmPrefix = npmGlobalPrefixFor(workspace);
    const npmCache = join(metadataRoot(workspace), "cache", "npm");
    const pnpmHome = pnpmHomeFor(workspace);
    const corepackHome = corepackHomeFor(workspace);
    const [npmPrefixSize, npmCacheSize, pnpmHomeSize, corepackHomeSize] = await Promise.all([
      dirSize(npmPrefix),
      dirSize(npmCache),
      dirSize(pnpmHome),
      dirSize(corepackHome),
    ]);
    return {
      workspace,
      node_version: process.versions.node ?? null,
      package_managers: {
        npm: commandAvailable("npm"),
        pnpm: commandAvailable("pnpm"),
        yarn: commandAvailable("yarn"),
        bun: commandAvailable("bun"),
      },
      lockfile,
      node_modules_exists: nodeModulesExists,
      install_needed: packageJsonExists && !nodeModulesExists,
      tooling: {
        npm_prefix: npmPrefix,
        npm_cache: npmCache,
        pnpm_home: pnpmHome,
        corepack_home: corepackHome,
        npm_prefix_size: npmPrefixSize,
        npm_cache_size: npmCacheSize,
        pnpm_home_size: pnpmHomeSize,
        corepack_home_size: corepackHomeSize,
      },
    };
  }

  async environment(
    cwdValue: string,
    inherited: NodeJS.ProcessEnv = process.env,
  ): Promise<NodeJS.ProcessEnv> {
    return workspaceEnvironmentVariables(await this.ensure(cwdValue), inherited);
  }

  async create(input: CreateEnvironmentInput): Promise<EnvironmentRevision> {
    const name = safeName(input.name);
    const preset = input.preset ? ENVIRONMENT_PRESETS[input.preset] : undefined;
    if (preset && input.language && input.language !== preset.language) {
      throw new Error(`Preset ${input.preset} is for ${preset.language} environments`);
    }
    const language = input.language ?? preset?.language ?? "python";
    const packages = cleanPackageSpecs(
      input.packages?.length
        ? input.packages
        : (preset?.packages ?? (language === "r" ? DEFAULT_R_PACKAGES : DEFAULT_PACKAGES)),
    );
    const previous = input.supersedes_revision_id
      ? (await this.list()).find((item) => item.revision_id === input.supersedes_revision_id)
      : undefined;
    if (input.supersedes_revision_id && !previous)
      throw new Error(`Environment revision not found: ${input.supersedes_revision_id}`);
    if (previous?.pip_packages?.length)
      throw new Error("Use workspace package installation to extend a revision with pip packages");
    const key = `${previous?.environment_id ?? name}\0${packages.join("\0")}`;
    const current = this.creating.get(key);
    if (current) return current;
    const operation = this.createRevision({
      environment_id: previous?.environment_id ?? `env_${name}_${randomUUID().slice(0, 8)}`,
      name,
      display_name: input.display_name?.trim() || name,
      language,
      packages,
      ...(previous ? { supersedes_revision_id: previous.revision_id } : {}),
    }).finally(() => this.creating.delete(key));
    this.creating.set(key, operation);
    return operation;
  }
  /** Install packages into the currently bound revision by creating a new immutable revision. */
  async installPackages(
    cwdValue: string,
    options: {
      manager: "pip" | "conda";
      packages: string[];
      expectedRevisionId: string;
      signal?: AbortSignal;
    },
  ): Promise<WorkspaceEnvironmentStatus> {
    const cleaned =
      options.manager === "pip"
        ? normalizePythonPackageSpecs(options.packages)
        : cleanPackageSpecs(options.packages);
    if (cleaned.length === 0) throw new Error("No packages requested");
    const cwd = resolve(cwdValue);
    return withWorkspaceWriteLock(cwd, async () => {
      const { signal } = options;
      signal?.throwIfAborted();
      const currentStatus = await this.status(cwd);
      if (options.expectedRevisionId !== currentStatus.revision_id) {
        throw new Error(
          "The workspace environment changed. Request installation again against its current revision.",
        );
      }
      if (!currentStatus.revision_id || !currentStatus.environment_id) {
        throw new Error(currentStatus.error ?? "Workspace has no ready bound environment revision");
      }
      const current = (await this.list()).find(
        (item) => item.revision_id === currentStatus.revision_id,
      );
      if (!current || current.status !== "ready")
        throw new Error("The bound revision is unavailable");
      const pip = options.manager === "pip";
      if (pip && current.language !== "python")
        throw new Error("PyPI installation requires a Python environment");
      const original = pip ? (current.pip_packages ?? []) : current.packages;
      const combined = [...new Set([...original, ...cleaned])];
      if (combined.length === original.length) return currentStatus;
      const pipPackages = pip ? combined : current.pip_packages;
      if (!pipPackages?.length) {
        const revision = await this.create({
          name: current.name,
          display_name: current.display_name,
          language: current.language,
          packages: combined,
          supersedes_revision_id: current.revision_id,
        });
        return this.bindUnlocked(cwd, revision);
      }
      if (!currentStatus.ready)
        throw new Error(currentStatus.error ?? "The bound Python environment is not ready");
      const condaExplicit = pip ? await readCondaExplicit(current.prefix) : undefined;
      const constraints = await resolvedPythonPackages(
        currentStatus.python,
        current.prefix,
        signal,
      );
      const revision = await this.createRevision(
        {
          environment_id: current.environment_id,
          name: current.name,
          display_name: current.display_name,
          language: current.language,
          packages: pip ? current.packages : combined,
          pip_packages: pipPackages,
          supersedes_revision_id: current.revision_id,
        },
        { condaExplicit, constraints, signal },
      );
      signal?.throwIfAborted();
      return this.bindUnlocked(cwd, revision);
    });
  }

  async recoverInterruptedInstalls(): Promise<number> {
    return withFileWriteLock(configPath(join("environments", "recover-installs")), async () => {
      let recovered = 0;
      for (const revision of await this.list()) {
        const pid = revision.build_owner_pid;
        if (
          revision.status !== "creating" ||
          !revision.pip_packages?.length ||
          !pid ||
          !Number.isSafeInteger(pid) ||
          pid < 1
        )
          continue;
        try {
          process.kill(pid, 0);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        }

        const prefix = join(environmentRoot(), revision.revision_id);
        if (
          !/^rev_[a-f0-9]{32}$/.test(revision.revision_id) ||
          resolve(revision.prefix) !== resolve(prefix)
        )
          continue;
        await rm(prefix, { recursive: true, force: true });
        await this.upsert({
          ...revision,
          status: "failed",
          build_owner_pid: undefined,
          failure: {
            stage: "recovery",
            message: "Package installation was interrupted when the server stopped.",
          },
        });
        recovered++;
      }
      return recovered;
    });
  }

  /** Promote a staging (creating) revision to ready after its health check passes. */
  async promote(revisionId: string): Promise<EnvironmentRevision> {
    const revision = (await this.list()).find((item) => item.revision_id === revisionId);
    if (!revision) throw new Error(`Environment revision not found: ${revisionId}`);
    if (revision.build_owner_pid)
      throw new Error("An active or interrupted package install cannot be promoted");
    if (revision.status !== "creating")
      throw new Error(`Only creating revisions can be promoted: ${revision.status}`);
    await this.runHealthCheck(revision.prefix, revision.language);
    const promoted: EnvironmentRevision = { ...revision, status: "ready" };
    await this.upsert(promoted);
    return promoted;
  }

  /** Roll the workspace back to the previous ready revision in the chain. */
  async rollback(cwdValue: string): Promise<WorkspaceEnvironmentStatus> {
    const cwd = resolve(cwdValue);
    return withWorkspaceWriteLock(cwd, async () => {
      const current = await this.binding(cwd);
      if (!current) throw new Error("Workspace has no bound environment revision");
      const revisions = await this.list();
      const currentRevision = revisions.find((item) => item.revision_id === current.revision_id);
      if (!currentRevision?.supersedes_revision_id)
        throw new Error("No previous revision to roll back to");
      const previous = revisions.find(
        (item) =>
          item.revision_id === currentRevision.supersedes_revision_id && item.status === "ready",
      );
      if (!previous)
        throw new Error(
          `Previous ready revision not found: ${currentRevision.supersedes_revision_id}`,
        );
      await this.verifyRevisionIntegrity(previous);
      return this.bindUnlocked(cwd, previous);
    });
  }

  private async provision(cwd: string): Promise<WorkspaceEnvironmentStatus> {
    const before = await this.status(cwd);
    if (before.ready) return before;
    if (before.error) throw new Error(before.error);
    if (process.env.NODE_ENV === "test") {
      // Test fixture only: production always provisions an immutable Micromamba
      // revision. One shared workspace-external venv keeps unit tests hermetic,
      // fast under parallel load, and avoids downloading Micromamba.
      testEnvironmentPrefix ??= (async () => {
        const root = await mkdtemp(join(tmpdir(), "pi-science-test-env-"));
        const prefix = join(root, "python");
        await this.run(defaultPythonExecutable(), ["-m", "venv", prefix], 120_000);
        return prefix;
      })();
      const prefix = await testEnvironmentPrefix.catch((error) => {
        testEnvironmentPrefix = undefined;
        throw error;
      });
      return this.statusFor(cwd, prefix, "micromamba", {
        ready: true,
        environment_id: "env_test",
        revision_id: "rev_test",
      });
    }
    const existing = (await this.list()).find(
      (item) =>
        item.environment_id === DEFAULT_ENVIRONMENT_ID &&
        item.status === "ready" &&
        !item.supersedes_revision_id,
    );
    const revision =
      existing ??
      (await this.createRevision({
        environment_id: DEFAULT_ENVIRONMENT_ID,
        name: "python-standard",
        display_name: "Python Standard",
        language: "python",
        packages: DEFAULT_PACKAGES,
      }));
    return this.bind(cwd, revision.revision_id);
  }

  private async createRevision(
    input: Omit<
      EnvironmentRevision,
      "revision_id" | "status" | "prefix" | "platform" | "created_at"
    >,
    options: { condaExplicit?: string; constraints?: string[]; signal?: AbortSignal } = {},
  ): Promise<EnvironmentRevision> {
    const revisionId = `rev_${randomUUID().replaceAll("-", "")}`;
    const finalPrefix = join(environmentRoot(), revisionId);
    let revision: EnvironmentRevision = {
      ...input,
      revision_id: revisionId,
      status: "creating",
      prefix: finalPrefix,
      platform: `${process.platform}-${process.arch}`,
      created_at: new Date().toISOString(),
      ...(input.pip_packages?.length ? { build_owner_pid: process.pid } : {}),
    };
    await this.upsert(revision);
    try {
      await mkdir(environmentRoot(), { recursive: true });
      const micromamba = await this.ensureMicromamba();
      // Conda prefixes are not safely relocatable: create at the final path and
      // use registry status as the publication boundary. Failed prefixes are
      // removed before the revision is marked failed.
      // Pass the same canonical paths to the package manager and its sandbox.
      // Pre-create the root so weakly_canonical never probes hidden ancestors.
      const cachePath = configPath(join("micromamba", "pkgs"));
      await mkdir(join(cachePath, "root"), { recursive: true });
      await mkdir(finalPrefix, { recursive: true });
      const cache = await realpath(cachePath);
      const installPrefix = await realpath(finalPrefix);
      const explicitDir = options.condaExplicit
        ? await mkdtemp(join(cache, ".explicit-"))
        : undefined;
      try {
        const args = ["create", "--yes", "--prefix", installPrefix];
        if (explicitDir) {
          const manifest = join(explicitDir, "packages.txt");
          await writeFile(manifest, options.condaExplicit!, { flag: "wx" });
          args.push("--file", manifest);
        } else {
          args.push("--channel", "conda-forge", "--strict-channel-priority", ...input.packages);
        }
        if (input.pip_packages?.length) args.push("--always-copy");
        await runEnvironmentProcess(
          micromamba,
          args,
          installPrefix,
          cache,
          20 * 60_000,
          { MAMBA_ROOT_PREFIX: join(cache, "root"), CONDA_PKGS_DIRS: cache, MAMBA_NO_RC: "true" },
          { requireSandbox: !!input.pip_packages?.length, signal: options.signal },
        );
      } finally {
        if (explicitDir) await rm(explicitDir, { recursive: true, force: true });
      }
      if (
        options.condaExplicit &&
        (await readCondaExplicit(finalPrefix)) !== options.condaExplicit
      ) {
        throw new Error("Rebuilt Conda packages differ from the bound revision");
      }
      if (input.pip_packages?.length) {
        const constraints = options.constraints ?? [];
        const wheels = await installPythonWheels(
          micromamba,
          installPrefix,
          input.pip_packages,
          constraints,
          options.signal,
        );
        const resolved = await resolvedPythonPackages(
          environmentPaths(finalPrefix).python,
          finalPrefix,
          options.signal,
        );
        const installed = new Set(resolved);
        const changed = constraints.filter((pin) => !installed.has(pin));
        if (changed.length)
          throw new Error(
            `Installation would change existing Python dependencies: ${changed.join(", ")}`,
          );
        revision = { ...revision, resolved_python_packages: resolved, pip_wheels: wheels };
      } else {
        await this.runHealthCheck(finalPrefix, input.language);
      }
      options.signal?.throwIfAborted();
      revision = {
        ...revision,
        status: "ready",
        build_owner_pid: undefined,
        integrity_snapshot: await integritySnapshot(finalPrefix),
      };
      await this.upsert(revision);
      return revision;
    } catch (error) {
      await rm(finalPrefix, { recursive: true, force: true });
      revision = {
        ...revision,
        status: "failed",
        build_owner_pid: undefined,
        failure: {
          stage: "create",
          message: error instanceof Error ? error.message : String(error),
        },
      };
      await this.upsert(revision);
      throw error;
    }
  }

  private async runHealthCheck(prefix: string, language: EnvironmentLanguage): Promise<void> {
    if (language === "r") {
      const rscript = join(
        environmentPaths(prefix).bin,
        process.platform === "win32" ? "Rscript.exe" : "Rscript",
      );
      if (!(await executable(rscript)))
        throw new Error("Environment health check failed: Rscript is missing");
      await runEnvironmentProcess(
        rscript,
        ["-e", "cat(R.version.string)"],
        prefix,
        undefined,
        30_000,
      );
    } else {
      const python = environmentPaths(prefix).python;
      if (!(await executable(python)))
        throw new Error("Environment health check failed: Python executable is missing");
      await runEnvironmentProcess(
        python,
        ["-I", "-B", "-c", "import sys; print(sys.version_info[:2])"],
        prefix,
        undefined,
        30_000,
      );
    }
  }

  /** Hard gate for attaching a revision to a workspace. Legacy records without a snapshot are
   * backfilled instead of failing so existing installations migrate lazily. */
  private async verifyRevisionIntegrity(revision: EnvironmentRevision): Promise<void> {
    if (revision.status !== "ready") return;
    const current = await integritySnapshot(revision.prefix);
    if (!revision.integrity_snapshot) {
      await this.upsert({ ...revision, integrity_snapshot: current });
      return;
    }
    if (isVersionedIntegritySnapshot(revision.integrity_snapshot)) {
      if (current.join("\n") !== revision.integrity_snapshot.join("\n"))
        throw new Error(snapshotDriftError(revision.revision_id));
      return;
    }

    // Validate the old name-only snapshot once before upgrading it, so a
    // pre-v2 revision is not silently trusted during migration.
    const legacyCurrent = await legacyIntegritySnapshot(revision.prefix);
    if (legacyCurrent.join("\n") !== revision.integrity_snapshot.join("\n"))
      throw new Error(snapshotDriftError(revision.revision_id));
    await this.upsert({ ...revision, integrity_snapshot: current });
  }

  private async registry(): Promise<EnvironmentRegistry> {
    if (this.environmentRepository)
      return { schema_version: 1, revisions: await this.environmentRepository.list() };
    const value = await readJson<EnvironmentRegistry>(registryPath(), {
      schema_version: 1,
      revisions: [],
    });
    return value.schema_version === 1 && Array.isArray(value.revisions)
      ? value
      : { schema_version: 1, revisions: [] };
  }

  private async upsert(revision: EnvironmentRevision): Promise<void> {
    if (this.environmentRepository) {
      await this.environmentRepository.upsert(revision);
      return;
    }
    const path = registryPath();
    await withFileWriteLock(path, async () => {
      const registry = await this.registry();
      await writeJsonAtomic(path, {
        schema_version: 1,
        revisions: [
          ...registry.revisions.filter((item) => item.revision_id !== revision.revision_id),
          revision,
        ],
      } satisfies EnvironmentRegistry);
    });
  }

  private statusFor(
    workspace: string,
    prefix: string,
    manager: NonNullable<WorkspaceEnvironmentStatus["manager"]>,
    extra: Partial<WorkspaceEnvironmentStatus>,
  ): WorkspaceEnvironmentStatus {
    const paths = environmentPaths(prefix);
    return {
      ready: false,
      workspace,
      prefix: prefix,
      python: paths.python,
      pip: paths.pip,
      r: environmentExecutable(prefix, "r"),
      manager,
      npm: {
        local_prefix: workspace,
        global_prefix: npmGlobalPrefixFor(workspace),
        cache: join(metadataRoot(workspace), "cache", "npm"),
      },
      ...extra,
    };
  }

  private async ensureMicromamba(): Promise<string> {
    const runtimeEnvironment = this.micromambaEnvironment();
    if (this.micromambaExecutable !== "micromamba") return this.micromambaExecutable;
    try {
      await this.run("micromamba", ["--version"], 10_000, runtimeEnvironment);
      return "micromamba";
    } catch {
      /* install pinned binary */
    }
    const platform =
      process.platform === "darwin"
        ? process.arch === "arm64"
          ? "osx-arm64"
          : "osx-64"
        : process.platform === "linux"
          ? process.arch === "arm64"
            ? "linux-aarch64"
            : "linux-64"
          : null;
    if (!platform || !MICROMAMBA_SHA256[platform])
      throw new Error(
        `Micromamba auto-install is unsupported on ${process.platform}-${process.arch}`,
      );
    const target = configPath(
      join("micromamba", "bin", process.platform === "win32" ? "micromamba.exe" : "micromamba"),
    );
    const usable = async (path: string): Promise<boolean> => {
      if (!(await executable(path))) return false;
      try {
        await this.run(path, ["--version"], 10_000, runtimeEnvironment);
        return true;
      } catch {
        return false;
      }
    };
    if (await usable(target)) return target;
    const lock = `${target}.install`;
    return withFileWriteLock(lock, async () => {
      if (await usable(target)) return target;
      await rm(target, { force: true });
      const url = micromambaDownloadUrl(platform);
      let data: Buffer | null = null;
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < MICROMAMBA_DOWNLOAD_ATTEMPTS; attempt += 1) {
        try {
          const response = await operatorFetch(url, { signal: AbortSignal.timeout(120_000) });
          if (response.ok) {
            data = Buffer.from(await response.arrayBuffer());
            break;
          }
          lastError = new Error(`HTTP ${response.status}`);
          // A new release asset can briefly return 404 while GitHub's CDN
          // propagates it. Retry 404 and transient server failures only.
          if (response.status !== 404 && response.status < 500) break;
        } catch (error) {
          const cause =
            error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
          lastError = new Error(
            `${error instanceof Error ? error.message : String(error)}${cause?.code ? ` (${cause.code})` : ""}`,
          );
        }
        if (attempt + 1 < MICROMAMBA_DOWNLOAD_ATTEMPTS)
          await delay(MICROMAMBA_RETRY_DELAY_MS * (attempt + 1));
      }
      if (!data)
        throw new Error(
          `Micromamba download failed after ${MICROMAMBA_DOWNLOAD_ATTEMPTS} attempts: ${lastError?.message ?? "unknown error"}`,
        );
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== MICROMAMBA_SHA256[platform])
        throw new Error(
          `Micromamba SHA-256 mismatch: expected ${MICROMAMBA_SHA256[platform]}, got ${actual}`,
        );
      await mkdir(join(configPath("micromamba"), "bin"), { recursive: true });
      const temporary = `${target}.${process.pid}.tmp`;
      let installed = false;
      try {
        await writeFile(temporary, data);
        await chmod(temporary, 0o755);
        if (!(await usable(temporary))) throw new Error("Downloaded micromamba is not executable");
        await rename(temporary, target);
        installed = true;
        return target;
      } finally {
        if (!installed) await rm(temporary, { force: true });
      }
    });
  }

  private async bindUnlocked(
    cwd: string,
    revision: EnvironmentRevision,
  ): Promise<WorkspaceEnvironmentStatus> {
    if (this.environmentRepository) {
      await this.environmentRepository.bind(cwd, revision);
      return this.status(cwd);
    }
    await mkdir(metadataRoot(cwd), { recursive: true });
    const path = bindingPath(cwd);
    await writeJsonAtomic(path, {
      schema_version: 1,
      environment_id: revision.environment_id,
      revision_id: revision.revision_id,
      bound_at: new Date().toISOString(),
    } satisfies ProjectEnvironmentBinding);
    return this.status(cwd);
  }

  private micromambaEnvironment(): NodeJS.ProcessEnv {
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !isInheritedRuntimeState(key)),
    );
    environment.MAMBA_ROOT_PREFIX = configPath("micromamba");
    environment.MAMBA_NO_RC = "true";
    return environment;
  }

  private async run(
    command: string,
    args: string[],
    timeout: number,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<void> {
    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      output: string;
    }>((done, reject) => {
      const child = spawn(command, args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout,
        killSignal: "SIGKILL",
      });
      const output: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
      child.once("error", reject);
      child.once("close", (code, signal) =>
        done({ code, signal, output: Buffer.concat(output).toString("utf8") }),
      );
    });
    if (result.code !== 0) {
      if (result.code === null && result.signal === "SIGKILL")
        throw new Error(`${command} timed out after ${timeout}ms`);
      throw new Error(`${command} failed: ${result.output || `exit ${result.code}`}`);
    }
  }
}
