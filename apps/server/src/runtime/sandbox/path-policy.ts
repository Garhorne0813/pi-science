import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { isArtifactSurfaceablePath } from "../artifacts/artifact-surface-policy.js";

export const isWithin = (root: string, path: string) => {
  const part = relative(root, path);
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
};
// macOS ships two system aliases: /var and /tmp resolve under /private. They are
// platform spelling, not attacker-controlled links, so `/var/folders/...` from
// os.tmpdir() must stay usable. Every other divergence remains rejected.
const systemAlias = (path: string, canonical: string): boolean =>
  process.platform === "darwin" &&
  (path === "/var" || path.startsWith("/var/") || path === "/tmp" || path.startsWith("/tmp/")) &&
  canonical === `/private${path}`;
export async function canonicalDirectory(path: string): Promise<string> {
  const normalized =
    process.platform === "win32"
      ? resolve(path).toLowerCase() === path.replaceAll("/", "\\").toLowerCase()
      : resolve(path) === path;
  if (!isAbsolute(path) || !normalized)
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  const canonical = await realpath(path);
  // Keep the caller's spelling unless a platform alias was accepted; Windows
  // realpath may change drive case and the path normalizer must preserve it.
  const aliased = relative(path, canonical) !== "";
  if (aliased && process.platform === "win32") return checkedWindowsDirectoryAlias(path, canonical);
  if (aliased && !systemAlias(path, canonical))
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  const resolved = aliased ? canonical : path;
  const volume = parse(resolved).root;
  for (let current = resolved; dirname(current) !== current; current = dirname(current)) {
    const member = relative(volume, current);
    if (member === ".." || member.startsWith(".." + sep) || isAbsolute(member))
      throw new Error("Sandbox directory aliases and symlinks are forbidden");
    if (!(await lstat(current)).isDirectory()) throw new Error("Sandbox requires real directories");
  }
  return resolved;
}
/** Windows can expand DOS short names in realpath. Accept a different
 * spelling only when both paths have the same real directory at every level. */
async function checkedWindowsDirectoryAlias(path: string, canonical: string): Promise<string> {
  const lexicalRoot = parse(path).root;
  const canonicalRoot = parse(canonical).root;
  if (relative(lexicalRoot, canonicalRoot) !== "")
    throw new Error("Sandbox directory aliases and symlinks are forbidden");

  let directory = path;
  let expanded = canonical;
  while (directory !== lexicalRoot && expanded !== canonicalRoot) {
    const [entry, target] = await Promise.all([
      windowsDirectoryIdentity(lexicalRoot, directory),
      windowsDirectoryIdentity(canonicalRoot, expanded),
    ]);
    if (entry.dev !== target.dev || entry.ino !== target.ino)
      throw new Error("Sandbox directory aliases and symlinks are forbidden");
    directory = dirname(directory);
    expanded = dirname(expanded);
  }
  if (directory !== lexicalRoot || expanded !== canonicalRoot)
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  return canonical;
}

async function windowsDirectoryIdentity(volume: string, path: string) {
  const member = relative(volume, path);
  if (!member || member === ".." || member.startsWith(".." + sep) || isAbsolute(member))
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink() || entry.ino === 0n)
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  return entry;
}

export const isSensitiveWorkspaceName = (name: string) =>
  name === "node_modules" ||
  !isArtifactSurfaceablePath(name) ||
  /^(?:credentials?|secrets?|final[-_]?tests?|holdout)(?:$|[._-])/i.test(name);
