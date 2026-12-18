import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { z } from "zod";
import { configRoot, withFileWriteLock, writeJsonAtomic } from "../../storage/persistence.js";
import { readOperatorConfig } from "./operator-config.js";
import { canonicalDirectory, isSensitiveWorkspaceName, isWithin } from "./path-policy.js";
import { pathsOverlap, runtimeReadPolicy } from "./read-grants.js";

export const hostGrantPathInput = z.string().min(1).max(4096);
export const hostGrantMode = z.enum(["ro", "rw"]);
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
  const canonicalWorkspace = await canonicalDirectory(workspace);
  const workspaceInfo = await lstat(canonicalWorkspace, { bigint: true });
  const root = await realpath(configRoot());
  const directory = join(root, "host-permissions");
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error("Host permissions require a private service-owned directory");
  const key = createHash("sha256")
    .update(
      JSON.stringify([canonicalWorkspace, String(workspaceInfo.dev), String(workspaceInfo.ino)]),
    )
    .digest("hex");
  const file = join(directory, `${key}.json`);
  try {
    return { file, ...stateSchema.parse(await readOperatorConfig(file, 1024 * 1024)) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { file, revision: 0, grants: [] as z.infer<typeof grant>[] };
  }
}

export async function canonicalHostGrant(path: string) {
  const requested = hostGrantPathInput.parse(path);
  const canonical = await canonicalDirectory(
    requested.startsWith("~/") ? `${homedir()}/${requested.slice(2)}` : requested,
  );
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
  const data = await realpath(configRoot());
  const policy = await runtimeReadPolicy();
  const protectedPaths = [data, ...policy.protectedRoots, process.env.PI_SCIENCE_SANDBOX_PROFILES];
  if (protectedPaths.some((root) => root && pathsOverlap(root, canonical)))
    throw new Error("Host folder overlaps protected service data");
  const info = await lstat(canonical, { bigint: true });
  if (!info.isDirectory()) throw new Error("Host folder must be a real directory");
  return { path: canonical, device: String(info.dev), inode: String(info.ino) };
}

export async function changeHostGrant(
  workspace: string,
  path: string,
  mode: z.infer<typeof hostGrantMode> | null,
  revision: number,
  approvedTarget?: Awaited<ReturnType<typeof canonicalHostGrant>>,
) {
  const { file } = await readHostGrants(workspace);
  return withFileWriteLock(file, async () => {
    const current = await readHostGrants(workspace);
    if (current.file !== file || current.revision !== revision)
      throw new Error("Folder access changed. Reload and retry.");
    const target = mode ? await canonicalHostGrant(path) : undefined;
    if (
      target &&
      approvedTarget &&
      (target.path !== approvedTarget.path ||
        target.device !== approvedTarget.device ||
        target.inode !== approvedTarget.inode)
    )
      throw new Error("The folder changed after approval");
    const existing = current.grants.find((entry) => entry.path === (target?.path ?? path));
    if (
      existing?.mode === mode &&
      existing.device === target?.device &&
      existing.inode === target?.inode
    )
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
