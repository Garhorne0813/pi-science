import { lstat, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { debuglog } from "node:util";
import { fileURLToPath } from "node:url";
import { loadSkills, ok, err, type NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { pathIsInside, userHome } from "../support/platform-utils.js";
import { readRegularFile } from "../runtime/sandbox/file-read.js";

const debug = debuglog("pi-science:skills");

export const MAX_SKILL_BYTES = 2 * 1024 * 1024;
export const INSTALL_MARKER = ".pi-science-skill-install";

export type SkillSource = "project" | "user" | "builtin";
export type SkillTarget = { scope: "user" } | { scope: "project"; cwd: string };

export function packagedSkillsRoot(): string {
  return resolve(
    process.env.PI_SCIENCE_SKILLS_DIR ??
      fileURLToPath(new URL("../../../../skills", import.meta.url)),
  );
}

export function skillTargetPaths(target: SkillTarget) {
  const anchor = target.scope === "project" ? resolve(target.cwd) : resolve(userHome());
  const root =
    target.scope === "project"
      ? join(anchor, ".pi", "skills")
      : join(anchor, ".pi", "agent", "skills");
  return { anchor, root };
}

export interface SkillRoot {
  source: SkillSource;
  path: string;
  anchor: string;
  workspace?: string;
  writable: boolean;
}

/** Highest priority first. The canonical User directory wins over compatibility roots. */
export function skillRoots(cwd?: string, configured: string[] = []): SkillRoot[] {
  const user = skillTargetPaths({ scope: "user" });
  const builtin = packagedSkillsRoot();
  const roots: SkillRoot[] = [
    ...(cwd
      ? [
          {
            source: "project" as const,
            path: skillTargetPaths({ scope: "project", cwd }).root,
            anchor: resolve(cwd),
            workspace: resolve(cwd),
            writable: true,
          },
        ]
      : []),
    { source: "user", path: user.root, anchor: user.anchor, writable: true },
    {
      source: "user",
      path: join(user.anchor, ".agents", "skills"),
      anchor: user.anchor,
      writable: false,
    },
    ...[...configured].reverse().map((path): SkillRoot => {
      const absolute = resolve(cwd ?? process.cwd(), path);
      return { source: "user", path: absolute, anchor: dirname(absolute), writable: false };
    }),
    { source: "builtin", path: builtin, anchor: dirname(builtin), writable: false },
  ];
  return roots.filter(
    (root, index) =>
      root.source === "builtin" ||
      (root.path !== builtin && roots.findIndex((item) => item.path === root.path) === index),
  );
}

export async function isSkillPathSafe(anchor: string, path: string): Promise<boolean> {
  if (!pathIsInside(anchor, path, true)) return false;
  let current = anchor;
  for (const part of relative(anchor, path).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// Legacy mirrors had no provenance marker. Require equality of the entire
// tree so a modified helper, extra asset or link keeps its project identity.
async function sameTree(source: string, target: string): Promise<boolean> {
  const [sourceEntries, targetEntries] = await Promise.all([
    readdir(source, { withFileTypes: true }),
    readdir(target, { withFileTypes: true }),
  ]);
  const entries = sourceEntries.filter((entry) => !entry.isSymbolicLink());
  if (entries.length !== targetEntries.length) return false;
  const byName = new Map(targetEntries.map((entry) => [entry.name, entry]));
  for (const entry of entries) {
    const other = byName.get(entry.name);
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory() && other?.isDirectory()) {
      if (!(await sameTree(from, to))) return false;
    } else if (entry.isFile() && other?.isFile()) {
      const [a, b] = await Promise.all([lstat(from), lstat(to)]);
      if (a.size !== b.size || a.size > MAX_SKILL_BYTES) return false;
      const [first, second] = await Promise.all([
        readRegularFile(from, MAX_SKILL_BYTES),
        readRegularFile(to, MAX_SKILL_BYTES),
      ]);
      if (!first.equals(second)) return false;
    } else {
      return false;
    }
  }
  return true;
}

export async function legacyMirrorRoots(projectRoot: string): Promise<string[]> {
  const builtin = packagedSkillsRoot();
  if (!(await isSkillPathSafe(dirname(builtin), builtin))) return [];
  if (!(await isSkillPathSafe(dirname(dirname(projectRoot)), projectRoot))) return [];
  const entries = await readdir(builtin, { withFileTypes: true }).catch(() => []);
  const mirrors = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async ({ name }) => {
        const source = join(builtin, name);
        const target = join(projectRoot, name);
        if (!(await isSkillPathSafe(builtin, join(source, "SKILL.md")))) return null;
        if (!(await isSkillPathSafe(projectRoot, target))) return null;
        return (await sameTree(source, target).catch(() => false)) ? target : null;
      }),
  );
  return mirrors.filter((path) => path !== null);
}

export async function loadSkillRoot(
  env: NodeExecutionEnv,
  root: SkillRoot,
  context: Parameters<typeof loadSkills>[2],
  projectMirrors?: string[],
) {
  if (!(await isSkillPathSafe(root.anchor, root.path))) return [];
  const mirrors =
    projectMirrors ?? (root.source === "project" ? await legacyMirrorRoots(root.path) : []);
  // SDK discovery can follow links. Keep managed discovery inside its declared
  // root and skip verified mirrors before opening any of their files.
  const confined = new Proxy(env, {
    get(target, key, receiver) {
      if (key === "readTextFile")
        return async (path: string) => {
          const member = relative(root.path, path);
          if (member && member !== ".." && !member.startsWith(".." + sep) && !isAbsolute(member)) {
            try {
              return ok((await readRegularFile(path, MAX_SKILL_BYTES)).toString("utf8"));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                debug("Unable to read skill file %s: %s", path, error);
              }
            }
          }
          return err({ code: "not_found", message: "Skill file is unavailable", path });
        };
      if (key === "canonicalPath")
        return async () => ({
          ok: false,
          error: { code: "not_found", message: "Skill links are excluded" },
        });
      if (key === "listDir")
        return async (...args: Parameters<NodeExecutionEnv["listDir"]>) => {
          const result = await target.listDir(...args);
          return result.ok
            ? {
                ...result,
                value: result.value.filter((entry) => !mirrors.includes(entry.path)),
              }
            : result;
        };
      return Reflect.get(target, key, receiver);
    },
  });
  const { skills } = await loadSkills(confined, root.path, context);
  return skills;
}

export function effectiveSkills<T extends { name: string }>(skills: T[]): T[] {
  const byName = new Map<string, T>();
  for (const skill of skills) if (!byName.has(skill.name)) byName.set(skill.name, skill);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function runtimeSkills(
  env: NodeExecutionEnv,
  roots: SkillRoot[],
  context: Parameters<typeof loadSkills>[2],
) {
  return effectiveSkills(
    (await Promise.all(roots.map((root) => loadSkillRoot(env, root, context)))).flat(),
  );
}
