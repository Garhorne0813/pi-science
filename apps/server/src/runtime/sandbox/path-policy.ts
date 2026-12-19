import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { isArtifactSurfaceablePath } from "../artifacts/artifact-surface-policy.js";

export const isWithin = (root: string, path: string) => {
  const part = relative(root, path);
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part));
};
// macOS ships two system aliases: /var and /tmp resolve under /private. They are
// platform spelling, not attacker-controlled links, so `/var/folders/...` from
// os.tmpdir() must stay usable. Every other divergence remains rejected.
function systemDirectoryPath(path: string): string {
  if (
    process.platform === "darwin" &&
    (path === "/var" || path.startsWith("/var/") || path === "/tmp" || path.startsWith("/tmp/"))
  )
    return `/private${path}`;
  return path;
}

export async function canonicalDirectoryIdentity(path: string) {
  const normalized = resolve(path);
  const windows = process.platform === "win32";
  if (
    !isAbsolute(path) ||
    (windows
      ? normalized.toLowerCase() !== path.replaceAll("/", "\\").toLowerCase()
      : normalized !== path)
  )
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  const candidate = systemDirectoryPath(normalized);
  const volume = parse(candidate).root;
  let current = volume;
  let info = await lstat(volume, { bigint: true });
  const member = relative(volume, candidate);
  if (member === ".." || member.startsWith(`..${sep}`) || isAbsolute(member))
    throw new Error("Sandbox directory aliases and symlinks are forbidden");
  for (const component of member ? member.split(sep) : []) {
    current = join(current, component);
    info = await lstat(current, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new Error("Sandbox directory aliases and symlinks are forbidden");
  }
  if (!info.isDirectory()) throw new Error("Sandbox requires real directories");

  // Compare the filesystem's spelling after checking every ancestor. This
  // preserves case/short-name handling without traversing unchecked links.
  const canonical = await realpath(current);
  if (relative(candidate, canonical) !== "") {
    if (!windows) throw new Error("Sandbox directory aliases and symlinks are forbidden");
    return { path: await checkedWindowsDirectoryAlias(path, canonical), info };
  }
  return { path: windows ? path : candidate, info };
}

export async function canonicalDirectory(path: string): Promise<string> {
  return (await canonicalDirectoryIdentity(path)).path;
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
