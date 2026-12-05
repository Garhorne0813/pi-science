import { ApplicationError, type ApplicationErrorKind } from "../../modules/application-error.js";
import {
  closeIdleWorkspaceRuntimes,
  hasActiveWorkspaceRuntimes,
} from "../agent/agent-runtime-manager.js";
import { withWorkspaceMutation, WorkspaceLifecycleBusyError } from "./workspace-lifecycle.js";
import type { JobCoordinator } from "../jobs/job-coordinator.js";
import type { NodeSessionService } from "../node/node-session-service.js";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  configPath,
  legacyMetadataRoot,
  moveWorkspaceMetadata,
  removeWorkspaceMetadata,
  workspaceStateRoot,
  readJson,
  withFileWriteLock,
  writeJsonAtomic,
} from "../../storage/persistence.js";
import { ensureProject, readProject, updateProject } from "../../project/project-registry.js";
import type { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import type { WorkspaceActivityCache } from "../../storage/workspace-activity.js";
import { pathIsInside, userHome } from "../../support/platform-utils.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import {
  assertNotWorkspaceRetirementPath,
  isWorkspaceRetirementPath,
  workspaceRetirementDirectoryName,
} from "../../support/workspace-retirement-path.js";
import { sessionRepository } from "../agent/agent-session-repository.js";

export function rootDir(): string {
  return resolve(process.env.PI_SCIENCE_WORKSPACES ?? join(userHome(), "pi-science-workspaces"));
}
const REGISTERED_WORKSPACES_FILE = "registered-workspaces.json";

async function rememberExternalWorkspace(path: string): Promise<void> {
  const canonicalPath = await realpath(path);
  const managedRoot = await realpath(rootDir()).catch(() => rootDir());
  if (pathIsInside(managedRoot, canonicalPath, true)) return;
  const registryPath = configPath(REGISTERED_WORKSPACES_FILE);
  await withFileWriteLock(registryPath, async () => {
    const registered = await readJson<string[]>(registryPath, []);
    const paths = [...new Set([...registered.map((value) => resolve(value)), canonicalPath])];
    await writeJsonAtomic(registryPath, paths);
  });
}

export async function knownWorkspacePaths(
  workspaceRepository?: WorkspaceRepository,
): Promise<string[]> {
  const paths = new Set<string>();
  if (workspaceRepository) {
    for (const location of await workspaceRepository.listKnown()) {
      if (
        isWorkspaceRetirementPath(location.path) ||
        isWorkspaceRetirementPath(workspaceIdentity(location.path))
      )
        continue;
      try {
        if ((await stat(location.path)).isDirectory()) paths.add(location.path);
        else await workspaceRepository.markMissing(location.path);
      } catch {
        await workspaceRepository.markMissing(location.path);
      }
    }
    return [...paths];
  }
  try {
    for (const name of await readdir(rootDir())) {
      const path = join(rootDir(), name);
      if (isWorkspaceRetirementPath(path) || isWorkspaceRetirementPath(workspaceIdentity(path)))
        continue;
      try {
        if (!(await stat(path)).isDirectory()) continue;
        const [project, legacy] = await Promise.all([
          readProject(path),
          stat(legacyMetadataRoot(path))
            .then((value) => value.isDirectory())
            .catch(() => false),
        ]);
        if (project || legacy) paths.add(path);
      } catch {
        /* skip */
      }
    }
  } catch {
    /* workspace root absent */
  }
  const [registered, pinned] = await Promise.all([
    readJson<string[]>(configPath(REGISTERED_WORKSPACES_FILE), []),
    readJson<string[]>(configPath("pinned.json"), []),
  ]);
  for (const value of [...registered, ...pinned]) {
    const path = resolve(value);
    if (isWorkspaceRetirementPath(path) || isWorkspaceRetirementPath(workspaceIdentity(path)))
      continue;
    try {
      if ((await stat(path)).isDirectory()) paths.add(path);
    } catch {
      /* stale pin */
    }
  }
  return [...paths];
}
export async function workspaceInfo(
  path: string,
  workspaceRepository: WorkspaceRepository | undefined,
  activity: WorkspaceActivityCache,
  repository = sessionRepository,
): Promise<Record<string, unknown>> {
  const project = await ensureProject(path);
  await workspaceRepository?.rememberWorkspace(path, {
    managed: pathIsInside(rootDir(), path, true),
    preservePath: pathIsInside(rootDir(), path, true),
  });
  const [sessions, metadata] = await Promise.all([repository.list(path), stat(path)]);
  const fileActivity = activity.get(path, metadata.mtime.getTime());
  const lastActivity = sessions.reduce(
    (latest, session) =>
      Math.max(latest, Date.parse(session.updated_at ?? session.created_at ?? "") || 0),
    fileActivity,
  );
  return {
    name: project.name,
    path,
    project_id: project.id,
    session_count: sessions.length,
    last_modified: metadata.mtime.toISOString(),
    last_activity_at: new Date(lastActivity).toISOString(),
  };
}
export function expandUserPath(path: string): string {
  if (path === "~") return resolve(userHome());
  return path.startsWith("~/") || path.startsWith("~\\")
    ? resolve(userHome(), path.slice(2))
    : resolve(path);
}
async function managedWorkspacePath(
  pathValue: string,
  action: "delete" | "rename",
): Promise<string> {
  const configuredRoot = rootDir();
  const requested = resolve(pathValue);
  assertNotWorkspaceRetirementPath(requested);
  if (!pathIsInside(configuredRoot, requested))
    throw new Error(`Cannot ${action} outside workspaces directory`);
  const canonicalRoot = await realpath(configuredRoot);
  let current = configuredRoot;
  for (const part of relative(configuredRoot, requested).split(sep).filter(Boolean)) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw new Error(`Cannot ${action} a workspace through a symlink or junction`);
  }
  const canonicalRequested = await realpath(requested);
  assertNotWorkspaceRetirementPath(canonicalRequested);
  if (!pathIsInside(canonicalRoot, canonicalRequested))
    throw new Error(`Cannot ${action} outside workspaces directory`);
  const workspaceParts = relative(canonicalRoot, canonicalRequested).split(sep).filter(Boolean);
  if (workspaceParts.length !== 1) throw new Error(`Cannot ${action} a nested workspace path`);
  const project = await readProject(canonicalRequested);
  const legacy = await stat(legacyMetadataRoot(canonicalRequested))
    .then((value) => value.isDirectory())
    .catch(() => false);
  if (!project && !legacy) throw new Error(`Cannot ${action} a directory that is not a workspace`);
  return canonicalRequested;
}

async function updateWorkspaceLocation(
  source: string,
  destination: string,
  workspaceRepository?: WorkspaceRepository,
  projectId?: string,
): Promise<void> {
  if (workspaceRepository && projectId) {
    const locations = await workspaceRepository.getByProject(projectId);
    let matching: (typeof locations)[number] | undefined;
    for (const location of locations) {
      const canonical = await realpath(location.path).catch(async () =>
        join(
          await realpath(dirname(location.path)).catch(() => dirname(location.path)),
          basename(location.path),
        ),
      );
      if (canonical === source) {
        matching = location;
        break;
      }
    }
    await workspaceRepository.moveLocation(projectId, matching?.path ?? source, destination, true);
    return;
  }
  const pinned = await readJson<string[]>(configPath("pinned.json"), []);
  let changed = false;
  const updated = await Promise.all(
    pinned.map(async (path) => {
      const requested = resolve(path);
      const canonical = await realpath(requested).catch(async () =>
        join(
          await realpath(dirname(requested)).catch(() => dirname(requested)),
          basename(requested),
        ),
      );
      if (canonical !== source) return path;
      changed = true;
      return destination;
    }),
  );
  if (changed) await writeJsonAtomic(configPath("pinned.json"), updated);
}

interface WorkspaceCatalog {
  activity: WorkspaceActivityCache;
  workspaceRepository?: WorkspaceRepository;
  repository?: typeof sessionRepository;
  jobs?: Pick<JobCoordinator, "hasActive">;
  sessions?: Pick<NodeSessionService, "hasActiveOperations" | "closeIdleWorkspace">;
}

function workspaceError(kind: ApplicationErrorKind, message: string) {
  return new ApplicationError(kind, "workspace_catalog", message);
}

function workspaceName(input: unknown): string {
  const name = String(input ?? "")
    .trim()
    .replace(/[\\/]/g, "-")
    .slice(0, 100);
  if (!name) throw workspaceError("invalid_input", "Invalid workspace name");
  return name;
}

async function ensureWorkspaceAvailable(path: string): Promise<void> {
  try {
    await stat(path);
  } catch {
    return;
  }
  throw workspaceError("conflict", "Workspace already exists");
}

export async function listWorkspaces({
  activity,
  workspaceRepository,
  repository,
}: WorkspaceCatalog) {
  const result = await Promise.all(
    (await knownWorkspacePaths(workspaceRepository)).map((path) =>
      workspaceInfo(path, workspaceRepository, activity, repository),
    ),
  );
  return result.sort((left, right) =>
    String(right.last_activity_at).localeCompare(String(left.last_activity_at)),
  );
}

export async function createWorkspace(
  { activity, workspaceRepository, repository }: WorkspaceCatalog,
  input: unknown,
) {
  const path = join(rootDir(), workspaceName(input));
  return mutateWorkspace([path], async () => {
    const parent = workspaceIdentity(dirname(path));
    const canonicalDestination = join(parent, basename(path));
    assertNotWorkspaceRetirementPath(path, canonicalDestination);
    if (workspaceRepository) {
      await workspaceRepository.assertNotRetiring(canonicalDestination);
    }
    await ensureWorkspaceAvailable(path);
    await mkdir(path, { recursive: true });
    return workspaceInfo(path, workspaceRepository, activity, repository);
  });
}

export async function openWorkspace(
  { activity, workspaceRepository, repository }: WorkspaceCatalog,
  input: unknown,
) {
  const path = await resolveWorkspaceDirectory(input);
  return mutateWorkspace([path], async () => {
    if (!workspaceRepository) await rememberExternalWorkspace(path);
    return workspaceInfo(path, workspaceRepository, activity, repository);
  });
}

async function resolveWorkspaceDirectory(input: unknown): Promise<string> {
  const requestedPath = expandUserPath(String(input ?? ""));
  try {
    assertNotWorkspaceRetirementPath(requestedPath);
    if (!(await stat(requestedPath)).isDirectory())
      throw workspaceError("invalid_input", "Not a directory");
    const canonical = await realpath(requestedPath);
    assertNotWorkspaceRetirementPath(canonical);
    return canonical;
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw workspaceError("not_found", "Folder not found");
  }
}

async function mutableWorkspacePath(
  { jobs, sessions }: WorkspaceCatalog,
  input: string,
  action: "rename" | "delete",
) {
  let path: string;
  try {
    path = await managedWorkspacePath(input, action);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR")
      throw workspaceError("not_found", "Workspace not found");
    throw workspaceError("forbidden", error instanceof Error ? error.message : String(error));
  }
  if (await jobs?.hasActive(path)) {
    const message =
      action === "rename"
        ? "Pause or cancel active jobs before renaming this workspace"
        : "Cancel active jobs before deleting this workspace";
    throw workspaceError("conflict", message);
  }
  if ((await sessions?.hasActiveOperations(path)) || (await hasActiveWorkspaceRuntimes(path)))
    throw workspaceError(
      "conflict",
      `Stop active conversations before ${action === "rename" ? "renaming" : "deleting"} this workspace`,
    );
  return path;
}

async function mutateWorkspace<T>(paths: string[], operation: () => Promise<T>): Promise<T> {
  try {
    return await withWorkspaceMutation(paths, operation);
  } catch (error) {
    if (error instanceof WorkspaceLifecycleBusyError)
      throw workspaceError("conflict", error.message);
    throw error;
  }
}

async function closeWorkspaceRuntimes({ sessions }: WorkspaceCatalog, path: string): Promise<void> {
  await sessions?.closeIdleWorkspace(path);
  await closeIdleWorkspaceRuntimes(path);
}

async function renameManagedDirectory(source: string, destination: string): Promise<void> {
  const managedRoot = await realpath(rootDir());
  const prefix = managedRoot.endsWith(sep) ? managedRoot : managedRoot + sep;
  const from = resolve(source);
  const to = resolve(destination);
  if (!from.startsWith(prefix) || dirname(from) !== managedRoot)
    throw workspaceError("forbidden", "Source is outside the managed workspace root");
  if (!to.startsWith(prefix) || dirname(to) !== managedRoot)
    throw workspaceError("forbidden", "Destination is outside the managed workspace root");
  await rename(from, to);
}

async function managedRetirementPath(requested: string): Promise<string> {
  const configuredRoot = rootDir();
  const path = resolve(requested);
  assertNotWorkspaceRetirementPath(path);
  if (!pathIsInside(configuredRoot, path) || relative(configuredRoot, dirname(path)) !== "")
    throw workspaceError(
      "forbidden",
      "Can only delete a direct child of the managed workspace root",
    );
  const root = await realpath(configuredRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw workspaceError("not_found", "Workspace not found");
    throw error;
  });
  const canonical = join(root, basename(path));
  assertNotWorkspaceRetirementPath(canonical);
  return canonical;
}

async function completeWorkspaceRetirement(
  repository: WorkspaceRepository,
  intent: NonNullable<Awaited<ReturnType<WorkspaceRepository["getRetirement"]>>>,
): Promise<void> {
  const { workspace_path: source, token, metadata_key: metadataKey, retired } = intent;
  const root = await realpath(rootDir());
  if (dirname(source) !== root || !/^[\da-f]{64}$/.test(metadataKey))
    throw workspaceError("forbidden", "Invalid managed workspace retirement");
  const staged = join(root, workspaceRetirementDirectoryName(token));

  if (!retired) {
    const directoryEntry = (path: string) =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    // Leave the staged directory in place until the SQLite move is durable.
    // Its presence identifies the old files even if the original path is reused.
    const stagedDirectory = await directoryEntry(staged);
    if (stagedDirectory) {
      if (!stagedDirectory.isDirectory() || stagedDirectory.isSymbolicLink())
        throw workspaceError("conflict", "Workspace deletion staging path is not a directory");
    } else {
      const original = await directoryEntry(source);
      if (original) {
        if (!original.isDirectory() || original.isSymbolicLink())
          throw workspaceError("conflict", "Workspace deletion source changed");
        await renameManagedDirectory(source, staged);
      }
    }
    await repository.retireLocation(intent);
  }

  // A replacement at source must survive retry. Its workspace-local metadata
  // is independent; the old local metadata is inside the staged directory.
  await rm(configPath(join("workspaces", metadataKey)), { recursive: true, force: true });
  await rm(staged, { recursive: true, force: true });
  await repository.finishRetirement(source, token);
}

async function moveRegisteredWorkspace(
  repository: WorkspaceRepository,
  projectId: string,
  source: string,
  destination: string,
  options: { name?: string; renameDirectory: boolean },
): Promise<void> {
  let directoryMoved = false;
  let metadataMoved = false;
  try {
    if (options.renameDirectory) {
      await renameManagedDirectory(source, destination);
      directoryMoved = true;
    }
    await moveWorkspaceMetadata(source, destination);
    metadataMoved = true;
    await repository.moveCanonicalLocation(projectId, source, destination, options.name);
  } catch (error) {
    if (metadataMoved) {
      let outcome: "source" | "destination";
      try {
        outcome = await repository.moveOutcome(projectId, source, destination);
      } catch {
        throw workspaceError(
          "unavailable",
          "Workspace database move outcome is unknown. Files were left at the destination",
        );
      }
      if (outcome === "destination") return;
    }
    try {
      if (metadataMoved) await moveWorkspaceMetadata(destination, source);
      if (directoryMoved) await renameManagedDirectory(destination, source);
    } catch {
      throw workspaceError(
        "unavailable",
        "Workspace database move was rejected and filesystem rollback failed",
      );
    }
    throw workspaceError(
      "internal",
      error instanceof Error ? error.message : "Workspace move failed",
    );
  }
}

export async function renameWorkspace(catalog: WorkspaceCatalog, input: unknown, newName: unknown) {
  const { activity, workspaceRepository, repository } = catalog;
  const root = rootDir();
  const name = workspaceName(newName);
  const requested = String(input ?? "");
  const destination = join(root, name);
  return mutateWorkspace([requested, destination], async () => {
    const source = await mutableWorkspacePath(catalog, requested, "rename");
    const canonicalDestination = join(await realpath(dirname(destination)), basename(destination));
    assertNotWorkspaceRetirementPath(destination, canonicalDestination);
    await ensureWorkspaceAvailable(destination);
    const sourceProject = await ensureProject(source);
    await closeWorkspaceRuntimes(catalog, source);
    if (workspaceRepository) {
      // The filesystem root may itself be configured through a directory alias.
      await workspaceRepository.assertNotRetiring(canonicalDestination);
      if (await workspaceRepository.getByCanonicalPath(canonicalDestination))
        throw workspaceError("conflict", "Destination already has a workspace registration");
      await moveRegisteredWorkspace(
        workspaceRepository,
        sourceProject.id,
        source,
        canonicalDestination,
        {
          name,
          renameDirectory: true,
        },
      );
      try {
        return await workspaceInfo(canonicalDestination, workspaceRepository, activity, repository);
      } catch {
        throw workspaceError(
          "unavailable",
          "Workspace rename committed but its details could not be loaded",
        );
      }
    }
    let workspaceMoved = false;
    let stateMoved = false;
    let registryMoved = false;
    try {
      await rename(source, destination);
      workspaceMoved = true;
      await moveWorkspaceMetadata(source, destination);
      stateMoved = true;
      await updateWorkspaceLocation(source, destination, workspaceRepository, sourceProject.id);
      registryMoved = true;
      await updateProject(destination, { name });
      return await workspaceInfo(destination, workspaceRepository, activity, repository);
    } catch (error) {
      if (registryMoved)
        await updateWorkspaceLocation(
          destination,
          source,
          workspaceRepository,
          sourceProject.id,
        ).catch(() => undefined);
      if (stateMoved) await moveWorkspaceMetadata(destination, source).catch(() => undefined);
      if (workspaceMoved) await rename(destination, source).catch(() => undefined);
      if (stateMoved && workspaceMoved)
        await updateProject(source, { name: sourceProject.name }).catch(() => undefined);
      throw workspaceError(
        "internal",
        error instanceof Error ? error.message : "Workspace rename failed",
      );
    }
  });
}

async function resolveRebindDestination(source: string, destinationPath: string): Promise<string> {
  const requested = expandUserPath(destinationPath);
  const roots = [userHome(), rootDir(), dirname(source)];
  const prefix = (path: string) => (path.endsWith(sep) ? path : path + sep);
  const allowedRoot = roots.find((root) => requested.startsWith(prefix(resolve(root))));
  if (!allowedRoot || !requested.startsWith(prefix(resolve(allowedRoot))))
    throw workspaceError(
      "forbidden",
      "Destination is outside the authorized workspace directories",
    );
  const canonicalRoot = await realpath(allowedRoot);
  const destination = await resolveWorkspaceDirectory(requested);
  if (!destination.startsWith(prefix(canonicalRoot)))
    throw workspaceError(
      "forbidden",
      "Destination resolves outside the authorized workspace directory",
    );
  return destination;
}

export async function rebindWorkspace(
  catalog: WorkspaceCatalog,
  projectId: string,
  sourcePath: string,
  destinationPath: string,
) {
  const { workspaceRepository, activity, repository } = catalog;
  if (!workspaceRepository)
    throw workspaceError("unavailable", "Workspace rebinding requires SQLite state");
  if (!projectId || !sourcePath.trim() || !destinationPath.trim())
    throw workspaceError("invalid_input", "Project ID and both paths are required");
  const requestedSource = expandUserPath(sourcePath);
  assertNotWorkspaceRetirementPath(requestedSource);
  const location = await workspaceRepository.getByCanonicalPath(requestedSource);
  if (!location || location.project_id !== projectId)
    throw workspaceError("not_found", "Project does not own the source location");
  const source = location.canonical_path;
  assertNotWorkspaceRetirementPath(source);
  const destination = await resolveRebindDestination(source, destinationPath);
  return mutateWorkspace([source, destination], async () => {
    await workspaceRepository.assertNotRetiring(source);
    await workspaceRepository.assertNotRetiring(destination);
    const current = await workspaceRepository.getByCanonicalPath(source);
    if (current?.project_id !== projectId)
      throw workspaceError("conflict", "Workspace location changed during rebinding");
    const sourceExists = await lstat(location.canonical_path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return false;
      },
    );
    if (sourceExists) throw workspaceError("conflict", "Source location still exists");
    if (await workspaceRepository.getByCanonicalPath(destination))
      throw workspaceError("conflict", "Destination already has a workspace registration");
    await ensureWorkspaceAvailable(workspaceStateRoot(destination));
    if (
      (await catalog.jobs?.hasActive(source)) ||
      (await catalog.sessions?.hasActiveOperations(source)) ||
      (await hasActiveWorkspaceRuntimes(source))
    )
      throw workspaceError("conflict", "Stop active conversations and jobs before rebinding");
    await closeWorkspaceRuntimes(catalog, source);
    await moveRegisteredWorkspace(workspaceRepository, projectId, source, destination, {
      renameDirectory: false,
    });
    const rebound = await workspaceRepository.getByCanonicalPath(destination);
    if (rebound?.project_id !== projectId)
      throw workspaceError("unavailable", "Rebound workspace registration is unavailable");
    return workspaceInfo(rebound.canonical_path, workspaceRepository, activity, repository);
  });
}

export async function deleteWorkspace(catalog: WorkspaceCatalog, input: unknown) {
  const requested = String(input ?? "");
  return mutateWorkspace([requested], async () => {
    const repository = catalog.workspaceRepository;
    if (repository) {
      const candidate = await managedRetirementPath(requested);
      // Serialize retries across processes as well as within this catalog.
      const lockPath = process.platform === "win32" ? candidate.toLowerCase() : candidate;
      const lockKey = createHash("sha256").update(lockPath).digest("hex");
      return withFileWriteLock(
        configPath(join("workspace-retirement-locks", lockKey)),
        async () => {
          let intent = await repository.getRetirement(candidate);
          if (!intent) {
            const path = await mutableWorkspacePath(catalog, requested, "delete");
            await closeWorkspaceRuntimes(catalog, path);
            const location = await repository.getByCanonicalPath(path);
            const projectId = location?.project_id ?? (await ensureProject(path)).id;
            await repository.beginRetirement(projectId, path);
            intent = await repository.getRetirement(path);
            if (!intent || intent.project_id !== projectId)
              throw workspaceError(
                "unavailable",
                "Workspace deletion intent could not be recorded",
              );
          }
          await completeWorkspaceRetirement(repository, intent);
          return { ok: true };
        },
      );
    }
    const path = await mutableWorkspacePath(catalog, requested, "delete");
    await closeWorkspaceRuntimes(catalog, path);
    try {
      await rm(path, { recursive: true });
    } catch {
      throw workspaceError("not_found", "Workspace not found");
    }
    await removeWorkspaceMetadata(path);
    return { ok: true };
  });
}
