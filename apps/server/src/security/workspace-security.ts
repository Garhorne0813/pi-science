import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathIsInside } from "../support/platform-utils.js";
import { readProject } from "../project/project-registry.js";
import { assertNotWorkspaceRetirementPath } from "../support/workspace-retirement-path.js";

async function canonicalizeForContainment(root: string, path: string): Promise<string> {
  const pathFromRoot = relative(root, path);
  if (isAbsolute(pathFromRoot)) throw new Error("Artifact path escapes the workspace");
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`)) {
    throw new Error("Artifact path escapes the workspace");
  }
  // The lexical check above prevents traversal before canonicalization; the
  // caller validates the canonical result against the workspace before use.
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(await canonicalizeForContainment(root, parent), basename(path));
  }
}

export async function validateWorkspaceCwd(cwd: string): Promise<string> {
  if (!cwd) throw new Error("Workspace path is required");
  const root = await realpath(resolve(cwd));
  assertNotWorkspaceRetirementPath(cwd, root);
  const marker = resolve(root, ".pi-science");
  const rootStat = await stat(root);
  if (!rootStat.isDirectory()) throw new Error(`Not a directory: ${cwd}`);
  if (await readProject(root)) return root;
  try {
    const markerStat = await stat(marker);
    if (markerStat.isDirectory()) return root;
  } catch {
    // A workspace outside the managed root must have the marker.
  }
  const managedRootValue = process.env.PI_SCIENCE_WORKSPACES;
  if (managedRootValue) {
    const configuredRoot = resolve(managedRootValue);
    const managedRoot = await realpath(configuredRoot).catch(() => configuredRoot);
    if (pathIsInside(managedRoot, root)) return root;
  }
  throw new Error(`Path is not a registered workspace: ${cwd}`);
}

export async function resolveWorkspaceFile(
  workspace: string,
  relativePath: string,
  _platform = process.platform,
): Promise<string> {
  if (!relativePath || isAbsolute(relativePath))
    throw new Error("Artifact path must be relative to the workspace");
  const root = await validateWorkspaceCwd(workspace);
  const candidate = resolve(root, relativePath);
  const canonicalCandidate = await canonicalizeForContainment(root, candidate);
  const relativePathFromRoot = relative(root, canonicalCandidate);
  if (
    isAbsolute(relativePathFromRoot) ||
    relativePathFromRoot === ".." ||
    relativePathFromRoot.startsWith(`..${sep}`)
  ) {
    throw new Error("Artifact path escapes the workspace");
  }
  const includesMetadata = relativePathFromRoot
    .split(/[\\/]/)
    .some((part) => part.toLowerCase() === ".pi-science");
  if (includesMetadata) throw new Error("Artifact metadata paths are not publishable");
  return canonicalCandidate;
}
