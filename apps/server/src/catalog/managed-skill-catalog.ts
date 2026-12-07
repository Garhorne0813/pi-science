import { discoverRaw, toSkillInfo } from "./skill-catalog.js";

/**
 * Global Settings show every project installation, plus shared installations.
 * Shared status there describes the global baseline. Workspace Settings show
 * which installation wins in that workspace.
 */
export async function unifiedSkillCatalog(
  workspaces: string[],
  configured?: string[],
  cwd?: string,
) {
  const shared = await discoverRaw(cwd, configured);
  const projects = cwd
    ? []
    : (
        await Promise.all(
          [...new Set(workspaces)].map((workspace) => discoverRaw(workspace, undefined, true)),
        )
      ).flat();
  const builtinNames = new Set(
    shared.filter((record) => record.source === "builtin").map((record) => record.metadata.name),
  );
  const winners = new Map<string, string>();
  return [...shared, ...projects]
    .map((record) => {
      const key = JSON.stringify([
        cwd ? null : (record.root?.workspace ?? null),
        record.metadata.name,
      ]);
      const winner = winners.get(key);
      if (record.runtimeDiscoverable && !winner) winners.set(key, record.skillId);
      return {
        ...toSkillInfo(record),
        effective: record.runtimeDiscoverable && !winner,
        shadowed_by: record.runtimeDiscoverable ? winner : undefined,
        builtin_conflict: record.source === "project" && builtinNames.has(record.metadata.name),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.skill_id.localeCompare(b.skill_id));
}
