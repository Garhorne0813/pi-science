import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { parse } from "yaml";
import { discover } from "../../catalog/skill-catalog.js";
import { pathIsInside } from "../../support/platform-utils.js";
import type { ExecutionScope, RuntimeSkillPolicy } from "./agent-runtime-types.js";

export const AGENT_NAME_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?$/;
const builtins = {
  explorer: {
    description: "Locate relevant files, symbols, and evidence in the workspace.",
    prompt:
      "Explore only the workspace areas relevant to your assignment. Inspect without editing. Return the relevant paths, line ranges or sections, what each establishes, and any gaps that affect the parent’s next decision.",
  },
  researcher: {
    description: "Investigate a focused question and compare source evidence.",
    prompt:
      "Investigate the assigned question using the supplied material and authorized retrieval tools. Return source-backed findings with references, distinguish observation from inference, and identify conflicting evidence and gaps. Report sources you could not verify.",
  },
  planner: {
    description: "Design a plan for a multi-step task with dependencies or trade-offs.",
    prompt:
      "Use the available evidence to design an actionable plan for the assigned goal. Return ordered steps, dependencies, validation criteria, and decisions that could change the approach. Leave implementation to the parent and make assumptions explicit.",
  },
  worker: {
    description: "Implement a bounded change with clear acceptance criteria.",
    prompt:
      "Implement the assigned change within its stated scope using authorized tools. Preserve unrelated work and run the relevant checks. Return the changes, checks actually run, and any blockers, including scope or ownership conflicts the parent needs to resolve.",
  },
  reviewer: {
    description: "Independently review a change, result, or claim against its evidence.",
    prompt:
      "Review the supplied work against the requested criteria and available evidence. Return findings in order of severity with locations or source references, their impact, and suggested fixes. State material gaps in coverage and leave changes to the parent.",
  },
};
export interface AgentDefinition {
  name: string;
  description: string;
  source: "builtin" | "project" | "skill";
  prompt: string;
  tools?: string[];
  executionScope?: ExecutionScope;
  scopeMigrationRequired?: boolean;
  path?: string;
}

/** Discover selectable roles; skill namespaces never fall back to bare agents. */
export async function discoverAgentDefinitions(
  cwd: string,
  policy: RuntimeSkillPolicy = { mode: "inherit" },
  configured?: string[],
): Promise<AgentDefinition[]> {
  const agents = new Map<string, AgentDefinition>(
    Object.entries(builtins).map(([name, role]) => [name, { name, source: "builtin", ...role }]),
  );
  const scan = async (directory: string, boundary: string, namespace?: string) => {
    let root: string;
    try {
      root = await realpath(boundary);
      if (!pathIsInside(root, await realpath(directory), true)) return;
    } catch {
      return;
    }
    const visit = async (current: string): Promise<void> => {
      for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const path = join(current, entry.name);
        if (entry.isDirectory() && !namespace) {
          await visit(path);
          continue;
        }
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".md") ||
          entry.name.endsWith(".chain.md") ||
          entry.name === "README.md"
        )
          continue;
        if (!pathIsInside(root, await realpath(path)) || (await stat(path)).size > 512 * 1024)
          continue;
        const text = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
        const front = text.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
        let meta;
        try {
          meta = front ? parse(front[1]!) : {};
        } catch {
          continue; /* malformed definitions do not disable the catalog */
        }
        if (!meta || typeof meta !== "object" || Array.isArray(meta)) continue;
        const local = namespace
          ? entry.name.slice(0, -3)
          : String(meta.name ?? entry.name.slice(0, -3));
        const name = namespace
          ? `${namespace}/${local}`
          : meta.package
            ? `${meta.package}.${local}`
            : local;
        if (!AGENT_NAME_PATTERN.test(name) || (!namespace && name.includes("/"))) continue;
        const tools =
          meta.tools === undefined
            ? undefined
            : Array.isArray(meta.tools)
              ? meta.tools
              : typeof meta.tools === "string"
                ? meta.tools
                    .split(",")
                    .map((v: string) => v.trim())
                    .filter(Boolean)
                : null;
        if (
          tools === null ||
          (tools !== undefined && !tools.every((v: unknown) => typeof v === "string"))
        )
          continue;
        if (
          meta.execution_scope !== undefined &&
          !["workspace", "confined", "candidate"].includes(meta.execution_scope)
        )
          continue;
        // Old Skill-local roles must not acquire workspace access when name checks disappear.
        agents.set(name, {
          name,
          description: String(meta.description ?? ""),
          source: namespace ? "skill" : "project",
          prompt: front ? text.slice(front[0].length) : text,
          tools,
          executionScope: meta.execution_scope ?? (namespace ? "candidate" : "workspace"),
          scopeMigrationRequired: !!namespace && meta.execution_scope === undefined,
          path: relative(cwd, path).replaceAll("\\", "/"),
        });
      }
    };
    try {
      await visit(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  await scan(join(cwd, ".pi", "agents"), cwd);
  if (policy.mode !== "none")
    for (const skill of await discover(cwd, configured)) {
      if (!skill.validation.valid) continue;
      const boundary = await realpath(skill.source === "project" ? cwd : skill.sourceRoot);
      if (!pathIsInside(boundary, await realpath(skill.sourcePath))) continue;
      if (
        (policy.mode === "allowlist" && !policy.skills.includes(skill.metadata.name)) ||
        (policy.mode === "denylist" && policy.skills.includes(skill.metadata.name))
      )
        continue;
      await scan(
        join(dirname(skill.sourcePath), "agents"),
        skill.source === "project" ? cwd : skill.sourceRoot,
        skill.metadata.name,
      );
    }
  return [...agents.values()].sort((a, b) => a.name.localeCompare(b.name));
}
export async function resolveAgentDefinition(
  cwd: string,
  name: string,
  policy?: RuntimeSkillPolicy,
  configured?: string[],
): Promise<AgentDefinition> {
  if (!AGENT_NAME_PATTERN.test(name)) throw new Error(`Invalid agent name: ${name}`);
  const definitions = await discoverAgentDefinitions(cwd, policy, configured);
  const definition =
    definitions.find((agent) => agent.name === name && agent.source !== "builtin") ??
    definitions.find(
      (agent) =>
        !name.includes("/") && agent.source === "project" && agent.path === `.pi/agents/${name}.md`,
    ) ??
    definitions.find((agent) => agent.name === name);
  if (!definition) throw new Error(`Unknown or disabled agent: ${name}`);
  return definition;
}
export function childToolAllowance(
  tools: string[] | undefined,
  parent: string[] = [],
  scope?: ExecutionScope,
): string[] {
  return (tools ?? parent).filter(
    (name) =>
      name !== "sandbox_run" &&
      ((scope !== "candidate" && scope !== "confined") ||
        ["read", "bash", "notebook_read", "notebook_run"].includes(name)) &&
      parent.includes(name) &&
      name !== "ask_user_question" &&
      (!name.startsWith("mcp_") ||
        (name.split("__").length === 3 && /^mcp__[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+$/.test(name))),
  );
}

export class ScopeMigrationRequiredError extends Error {
  readonly code = "scope_migration_required";
  constructor(message: string) {
    super(`scope_migration_required: ${message}`);
    this.name = "ScopeMigrationRequiredError";
  }
}

/** Any assigned/inherited restriction wins; definitions can only narrow it. */
export function childExecutionScope(
  definition: AgentDefinition,
  inherited?: ExecutionScope,
  candidateId?: string,
): ExecutionScope {
  if (definition.scopeMigrationRequired)
    throw new ScopeMigrationRequiredError(
      `Skill-local agent ${definition.name} is missing execution_scope in ${definition.path ?? "its role file"}. Review its access and explicitly declare execution_scope: workspace or execution_scope: confined (legacy candidate is also supported); confined execution requires a server-bound grant. Then dispatch a new task. No workspace access was inferred.`,
    );
  if (inherited === "confined" || definition.executionScope === "confined") return "confined";
  return candidateId || inherited === "candidate" || definition.executionScope === "candidate"
    ? "candidate"
    : "workspace";
}
