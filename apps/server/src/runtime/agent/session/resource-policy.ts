import { configPath as globalConfigPath, readJson } from "../../../storage/persistence.js";
import type { RuntimeSkillPolicy } from "../agent-runtime-types.js";

export async function globalSkillPolicy(): Promise<RuntimeSkillPolicy> {
  const settings = await readJson<{ skill_policy?: RuntimeSkillPolicy }>(
    globalConfigPath("config.json"),
    {},
  );
  const policy = settings.skill_policy;
  if (policy?.mode === "inherit" || policy?.mode === "none") return { mode: policy.mode };
  if (
    (policy?.mode === "allowlist" || policy?.mode === "denylist") &&
    Array.isArray(policy.skills)
  ) {
    return {
      mode: policy.mode,
      skills: policy.skills.filter((name): name is string => typeof name === "string"),
    };
  }
  return { mode: "inherit" };
}

export function applySkillPolicy<T extends { name: string }>(
  skills: T[],
  policy: RuntimeSkillPolicy,
): T[] {
  if (policy.mode === "none") return [];
  if (policy.mode === "inherit") return skills;
  const names = new Set(policy.skills);
  return skills.filter((skill) =>
    policy.mode === "allowlist" ? names.has(skill.name) : !names.has(skill.name),
  );
}
