import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { configRoot, withFileWriteLock, writeJsonAtomic } from "../../storage/persistence.js";
import { readOperatorConfig } from "./operator-config.js";
import { canonicalDirectoryIdentity, isSensitiveWorkspaceName, isWithin } from "./path-policy.js";
import { pathsOverlap, runtimeReadPolicy } from "./read-grants.js";

export const hostGrantPathInput = z.string().min(1).max(4096);
export const hostGrantMode = z.enum(["ro", "rw"]);
export const hostGrantVersion = z.object({
  workspaceKey: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().nonnegative(),
});
const grant = z
  .object({
    path: hostGrantPathInput,
    mode: hostGrantMode,
    device: z.string(),
    inode: z.string(),
  })
  .strict();
const stateSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    grants: z.array(grant).max(128),
  })
  .strict();

export async function readHostGrants(workspace: string) {
  const { path: canonicalWorkspace, info: workspaceInfo } =
    await canonicalDirectoryIdentity(workspace);
  const root = await realpath(configRoot());
  const directory = join(root, "host-permissions");
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error("Host permissions require a private service-owned directory");
  const workspaceKey = createHash("sha256")
    .update(
      JSON.stringify([canonicalWorkspace, String(workspaceInfo.dev), String(workspaceInfo.ino)]),
    )
    .digest("hex");
  const file = join(directory, `${workspaceKey}.json`);
  try {
    return {
      file,
      workspaceKey,
      ...stateSchema.parse(await readOperatorConfig(file, 1024 * 1024)),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { file, workspaceKey, revision: 0, grants: [] as z.infer<typeof grant>[] };
  }
}

export async function canonicalHostGrant(path: string) {
  const requested = hostGrantPathInput.parse(path);
  const home = homedir();
  const candidate = requested.startsWith("~/") ? `${home}/${requested.slice(2)}` : requested;
  if (
    !isAbsolute(candidate) ||
    resolve(candidate) !== candidate ||
    (requested.startsWith("~/") && !candidate.startsWith(`${home}${sep}`))
  )
    throw new Error("Select an absolute directory path without aliases or traversal");
  const data = await realpath(configRoot());
  const policy = await runtimeReadPolicy();
  const protectedPaths = [data, ...policy.protectedRoots, process.env.PI_SCIENCE_SANDBOX_PROFILES];
  checkHostGrantPath(candidate, protectedPaths);
  const { path: canonical, info } = await canonicalDirectoryIdentity(candidate);
  if (canonical !== candidate) checkHostGrantPath(canonical, protectedPaths);
  return { path: canonical, device: String(info.dev), inode: String(info.ino) };
}

function checkHostGrantPath(canonical: string, protectedPaths: (string | undefined)[]) {
  if (
    [
      homedir(),
      "/",
      "/Users",
      "/home",
      "/usr",
      "/usr/local",
      "/opt",
      "/etc",
      "/private/etc",
      "/var",
      "/private/var",
      "/private",
      "/tmp",
      "/private/tmp",
      "/Volumes",
    ].includes(canonical) ||
    canonical.split(sep).some((part) => part && isSensitiveWorkspaceName(part)) ||
    pathsOverlap(canonical, join(homedir(), "Library", "Keychains"))
  )
    throw new Error("Select a narrow directory outside protected paths");
  if (protectedPaths.some((root) => root && pathsOverlap(root, canonical)))
    throw new Error("Host folder overlaps protected service data");
}

export function sameHostGrantDirectory(
  left: Pick<z.infer<typeof grant>, "path" | "device" | "inode">,
  right: Pick<z.infer<typeof grant>, "path" | "device" | "inode">,
): boolean {
  return left.path === right.path && left.device === right.device && left.inode === right.inode;
}

export async function changeHostGrant(
  workspace: string,
  path: string,
  mode: z.infer<typeof hostGrantMode> | null,
  expected: z.infer<typeof hostGrantVersion>,
  approvedTarget?: Awaited<ReturnType<typeof canonicalHostGrant>>,
) {
  const { file } = await readHostGrants(workspace);
  return withFileWriteLock(file, async () => {
    const current = await readHostGrants(workspace);
    if (
      current.file !== file ||
      current.workspaceKey !== expected.workspaceKey ||
      current.revision !== expected.revision
    )
      throw new Error("Folder access changed. Reload and retry.");
    const target = mode ? await canonicalHostGrant(path) : undefined;
    if (target && approvedTarget && !sameHostGrantDirectory(target, approvedTarget))
      throw new Error("The folder changed after approval");
    const existing = current.grants.find((entry) => entry.path === (target?.path ?? path));
    if (existing?.mode === mode && target && sameHostGrantDirectory(existing, target))
      return current.revision;
    if (!existing && !target) return current.revision;
    const grants = current.grants.filter((entry) => entry !== existing);
    if (target && mode) grants.push({ ...target, mode });
    const next = stateSchema.parse({ revision: current.revision + 1, grants });
    await writeJsonAtomic(file, next, { mode: 0o600 });
    return next.revision;
  });
}

export function coveringHostGrant(
  grants: { path: string; mode: "ro" | "rw" }[],
  path: string,
  mode: "ro" | "rw",
) {
  return grants.find(
    (entry) => isWithin(entry.path, path) && (mode === "ro" || entry.mode === "rw"),
  );
}
