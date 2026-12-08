/**
 * Discovery, validation, and metadata for Pi-Science skills.
 *
 * Ported from backend/services/skill_catalog.py. Uses a real YAML parser
 * (not hand-rolled key/value splitting) and scans project + user + builtin
 * sources with precedence-based deduplication.
 */

import { debuglog } from "node:util";
import { createHash } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import {
  effectiveSkills,
  INSTALL_MARKER,
  isSkillPathSafe,
  legacyMirrorRoots,
  loadSkillRoot,
  MAX_SKILL_BYTES,
  skillRoots,
  type SkillRoot,
} from "./skill-sources.js";
import { parse as parseYaml } from "yaml";
import {
  skillMetadataSchema,
  type SkillContent,
  type SkillFile,
  type SkillInfo,
  type SkillMetadata,
  type SkillValidation,
} from "@pi-science/contracts";
import { readRegularFile } from "../runtime/sandbox/file-read.js";
import { canonicalDirectory } from "../runtime/sandbox/policy.js";
import { pathIsInside } from "../support/platform-utils.js";

const debug = debuglog("pi-science:skills");
const FRONT_MATTER = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/;
const MAX_REFERENCE_BYTES = 512 * 1024;
// Claude Code Agent Skills top-level fields that pi-science parses but does
// not enforce. Accepting them keeps front matter parseable, but surfacing a
// warning prevents authors from believing Claude-only semantics apply here.
const CLAUDE_ONLY_FIELDS = ["allowed-tools", "model"];
// Progressive disclosure budget: the description is surfaced to the model at
// discovery time, so an overlong one inflates every conversation's context.
const MAX_DESCRIPTION_BYTES = 1024;

export interface DiscoveredSkill {
  sourcePath: string;
  sourceRoot: string;
  source: string;
  metadata: SkillMetadata;
  validation: SkillValidation;
  digest: string;
  skillId: string;
  files: SkillFile[];
  root?: SkillRoot;
  runtimeDiscoverable?: boolean;
}

function now(): string {
  return new Date().toISOString();
}

async function readSkillDirectory(root: string, dir: string) {
  if (!pathIsInside(root, dir, true)) return [];
  try {
    const boundary = await canonicalDirectory(root);
    const directory = await canonicalDirectory(dir);
    // Check the canonical paths, including Windows paths on different drives.
    const suffix = relative(boundary, directory);
    if (suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix)) return [];
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      debug("Unable to scan skill directory %s: %s", dir, error);
    }
    return [];
  }
}

async function collectFiles(root: string, dir: string): Promise<string[]> {
  const result: string[] = [];
  const entries = await readSkillDirectory(root, dir);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...(await collectFiles(root, path)));
    else if (entry.isFile() && entry.name !== INSTALL_MARKER) result.push(path);
  }
  return result;
}

async function computeDigest(skillDir: string, files: string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const file of files) {
    const rel = relative(skillDir, file);
    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_REFERENCE_BYTES) continue;
    hash.update(rel);
    hash.update("\0");
    try {
      hash.update(await readRegularFile(file, MAX_REFERENCE_BYTES));
    } catch {
      continue;
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 32);
}

function computeSkillId(name: string, source: string): string {
  return createHash("sha256").update(`${source}:${name}`).digest("hex").slice(0, 20);
}

interface FrontMatterResult {
  payload: Record<string, unknown>;
  errors: string[];
}

async function readFrontMatter(path: string): Promise<FrontMatterResult> {
  const errors: string[] = [];
  let text: string;
  try {
    const info = await stat(path);
    if (info.size > MAX_SKILL_BYTES) {
      return { payload: {}, errors: [`SKILL.md exceeds ${MAX_SKILL_BYTES} bytes`] };
    }
    text = (await readRegularFile(path, MAX_SKILL_BYTES)).toString("utf8");
  } catch (exc) {
    return { payload: {}, errors: [`unable to read SKILL.md: ${exc}`] };
  }
  // Normalize CRLF -> LF before front-matter extraction and YAML parsing.
  // The yaml package keeps a trailing \r in scalar values on CRLF input
  // (e.g. risk: low\r), which fails enum validation; block scalars can fail
  // parsing outright. This defends user-provided skills edited on Windows
  // even when the repo itself is LF (see .gitattributes).
  text = text.replace(/\r\n/g, "\n");
  const match = text.match(FRONT_MATTER);
  if (!match) {
    return { payload: {}, errors: ["SKILL.md must start with YAML front matter"] };
  }
  let payload: unknown;
  try {
    payload = parseYaml(match[1] ?? "");
  } catch (exc) {
    return { payload: {}, errors: [`invalid YAML front matter: ${exc}`] };
  }
  if (payload === null || payload === undefined) {
    return { payload: {}, errors: ["front matter is empty"] };
  }
  if (typeof payload !== "object" || Array.isArray(payload)) {
    return { payload: {}, errors: ["front matter must be a YAML mapping"] };
  }
  return { payload: payload as Record<string, unknown>, errors };
}

function normaliseRequirements(value: unknown): Record<string, unknown>[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    return [{ name: String(value), kind: "other" }];
  }
  return value.map((item) => {
    if (typeof item === "string") return { name: item, kind: "other" };
    if (item !== null && typeof item === "object") return item as Record<string, unknown>;
    return { name: String(item), kind: "other" };
  });
}

function normaliseThirdParty(value: unknown): Record<string, unknown>[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) {
    if (typeof value === "object" && value !== null) return [value as Record<string, unknown>];
    return [{ name: String(value), kind: "other" }];
  }
  return value.map((item) => {
    if (typeof item === "string") return { name: item, kind: "other" };
    if (item !== null && typeof item === "object") return item as Record<string, unknown>;
    return { name: String(item), kind: "other" };
  });
}

function metadataWarnings(
  metadata: SkillMetadata,
  payload: Record<string, unknown>,
  dirName: string,
  files: SkillFile[],
): string[] {
  const warnings: string[] = [];
  const licenseDeclared = typeof payload.license === "string" && payload.license.trim() !== "";
  if (!licenseDeclared) {
    warnings.push('license is not declared in front matter; defaulted to "UNLICENSED"');
  }
  if (metadata.description.length > MAX_DESCRIPTION_BYTES) {
    warnings.push(
      `description exceeds ${MAX_DESCRIPTION_BYTES} characters; keep the first line short so discovery stays cheap (progressive disclosure)`,
    );
  }
  if (dirName !== metadata.name) {
    warnings.push(`directory name "${dirName}" does not match skill name "${metadata.name}"`);
  }
  for (const field of CLAUDE_ONLY_FIELDS) {
    if (field in payload)
      warnings.push(
        `field "${field}" is a Claude Code Agent Skills field and is not honored by pi-science`,
      );
  }
  for (const file of files) {
    if (file.size > MAX_REFERENCE_BYTES)
      warnings.push(
        `file ${file.path} exceeds ${MAX_REFERENCE_BYTES} bytes; large files slow seeding and digest computation`,
      );
  }
  if (metadata.third_party.length > 0 && !metadata.third_party.some((item) => item.license)) {
    warnings.push("third_party entries do not declare a license");
  }
  if (
    metadata.risk === "high" &&
    metadata.required_tools.length === 0 &&
    metadata.required_mcp_tools.length === 0
  ) {
    warnings.push("high-risk skills should declare required tools or MCP tools");
  }
  return warnings;
}

async function skillFiles(files: string[], sourceRoot: string): Promise<SkillFile[]> {
  const result: SkillFile[] = [];
  for (const file of files) {
    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    const rel = relative(sourceRoot, file);
    const size = info.size;
    const name = file.split(sep).at(-1) ?? file;
    let kind: SkillFile["kind"] = "other";
    if (name === "SKILL.md") {
      kind = "skill";
    } else if (file.includes(`${sep}reference${sep}`)) {
      kind = "reference";
    } else if (/\.(py|js|ts|sh)$/.test(name)) {
      kind = "helper";
    } else if (
      ["requirements.lock", "requirements.txt", "pyproject.toml", "package.json"].includes(name)
    ) {
      kind = "requirement";
    }
    result.push({ path: rel, kind, size });
  }
  return result;
}

function locationOf(skill: DiscoveredSkill): string {
  const rel = relative(skill.sourceRoot, skill.sourcePath);
  // Display paths are always posix-style, regardless of host separators.
  if (rel.startsWith("..") || rel === "") {
    return (skill.sourcePath.split(sep).at(-1) ?? skill.sourcePath).split(sep).join("/");
  }
  return rel.split(sep).join("/");
}

export async function parseSkill(
  path: string,
  source: string,
  sourceRoot: string,
  standalone = false,
): Promise<DiscoveredSkill> {
  const { payload: rawPayload, errors: readErrors } = await readFrontMatter(path);
  const payload: Record<string, unknown> = { ...rawPayload };
  // Legacy skills often use a bare requirements list; normalisation keeps
  // those skills loadable while making the public contract strict.
  payload.requirements = normaliseRequirements(payload.requirements);
  payload.third_party = normaliseThirdParty(payload.third_party);

  const validationErrors: string[] = [...readErrors];
  const parsed = skillMetadataSchema.safeParse(payload);
  let metadata: SkillMetadata;

  if (parsed.success) {
    metadata = parsed.data;
  } else {
    const rawName =
      typeof payload.name === "string"
        ? payload.name
        : (dirname(path).split(sep).at(-1) ?? "invalid-skill");
    const normalized = rawName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "");
    let end = normalized.length;
    while (end > 0 && normalized[end - 1] === "-") end--;
    const fallbackName = normalized.slice(0, Math.min(end, 80)) || "invalid-skill";
    metadata = skillMetadataSchema.parse({
      name: fallbackName,
      description:
        (typeof payload.description === "string" && payload.description.slice(0, 4000)) ||
        "Invalid skill metadata",
    });
    validationErrors.push(
      ...parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    );
  }

  const paths = standalone ? [path] : (await collectFiles(sourceRoot, dirname(path))).sort();
  const files = await skillFiles(paths, sourceRoot);
  if (
    source === "builtin" &&
    (typeof payload.license !== "string" || payload.license.trim() === "")
  ) {
    validationErrors.push("builtin skills must declare a license in front matter");
  }
  const dirName = dirname(path).split(sep).at(-1) ?? "";
  const validation: SkillValidation = {
    valid: validationErrors.length === 0,
    errors: validationErrors,
    warnings: metadataWarnings(metadata, payload, dirName, files),
    checked_at: now(),
  };

  return {
    sourcePath: path,
    sourceRoot,
    source,
    metadata,
    validation,
    digest: await computeDigest(dirname(path), paths),
    skillId: computeSkillId(resolve(path), source),
    files,
  };
}

async function scanDir(
  directory: string,
  source: string,
  root: string,
): Promise<DiscoveredSkill[]> {
  const result: DiscoveredSkill[] = [];
  const allFiles = (await collectFiles(root, directory)).sort();
  const skillFiles = allFiles.filter((f) => f.split(sep).at(-1) === "SKILL.md");
  for (const path of skillFiles) {
    try {
      result.push(await parseSkill(path, source, root));
    } catch {
      continue;
    }
  }
  return result;
}

async function declaredSkillPaths(
  root: string,
  dir: string,
  ignored: Set<string>,
  unavailableNames?: Set<string>,
): Promise<string[]> {
  const entries = await readSkillDirectory(root, dir);
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.name === "SKILL.md") {
      if (entry.isFile()) paths.push(path);
      // Remember direct-child linked declarations without following the link.
      if (entry.isSymbolicLink() && dirname(dir) === root) {
        unavailableNames?.add(basename(dir));
      }
    }
    if (
      entry.isDirectory() &&
      !entry.name.startsWith(".") &&
      entry.name !== "node_modules" &&
      !ignored.has(path)
    ) {
      paths.push(...(await declaredSkillPaths(root, path, ignored, unavailableNames)));
    }
  }
  return paths;
}

export async function discoverRaw(
  cwd?: string,
  configured?: string[],
  onlyProject = false,
  unavailableNames?: Set<string>,
): Promise<DiscoveredSkill[]> {
  const env = new NodeExecutionEnv({ cwd: cwd ?? process.cwd(), shellEnv: {} });
  const roots = skillRoots(cwd, configured).filter(
    (root) => !onlyProject || root.source === "project",
  );
  const records = await Promise.all(
    roots.map(async (root) => {
      if (!(await isSkillPathSafe(root.anchor, root.path))) return [];
      const mirrors = root.source === "project" ? await legacyMirrorRoots(root.path) : [];
      const [skills, declared] = await Promise.all([
        loadSkillRoot(env, root, BACKGROUND_CONTEXT, mirrors),
        declaredSkillPaths(root.path, root.path, new Set(mirrors), unavailableNames),
      ]);
      const loaded = new Map(skills.map((skill) => [skill.filePath, skill]));
      const paths = new Set([...loaded.keys(), ...declared]);
      return Promise.all(
        [...paths].map(async (path) => {
          const skill = loaded.get(path);
          const record = await parseSkill(
            path,
            root.source,
            root.workspace ?? root.path,
            dirname(path) === root.path || !path.endsWith(`${sep}SKILL.md`),
          );
          return {
            ...record,
            root,
            runtimeDiscoverable: Boolean(skill),
            metadata: skill ? { ...record.metadata, name: skill.name } : record.metadata,
          };
        }),
      );
    }),
  );
  return records.flat();
}

function resolveEffective(records: DiscoveredSkill[]): DiscoveredSkill[] {
  return effectiveSkills(
    records
      .filter((record) => record.runtimeDiscoverable)
      .map((record) => ({ ...record, name: record.metadata.name })),
  );
}

export async function discover(
  cwd: string = ".",
  configured?: string[],
): Promise<DiscoveredSkill[]> {
  return resolveEffective(await discoverRaw(cwd, configured));
}

export function toSkillInfo(
  record: DiscoveredSkill,
  enabled = true,
  shadowed: string[] = [],
): SkillInfo {
  let quality: SkillInfo["quality"] = record.validation.valid ? "validated" : "draft";
  const declared = (record.metadata as Record<string, unknown>).quality;
  if (declared === "verified" || declared === "deprecated") {
    quality = declared;
  }
  return {
    skill_id: record.skillId,
    digest: record.digest,
    name: record.metadata.name,
    description: record.metadata.description,
    version: record.metadata.version,
    category: record.metadata.category,
    license: record.metadata.license,
    risk: record.metadata.risk,
    compatibility:
      typeof record.metadata.compatibility === "string"
        ? record.metadata.compatibility
        : record.metadata.compatibility == null
          ? undefined
          : JSON.stringify(record.metadata.compatibility),
    quality,
    location: locationOf(record),
    source: record.source as SkillInfo["source"],
    enabled,
    requirements: record.metadata.requirements,
    third_party: record.metadata.third_party,
    entrypoints: record.metadata.entrypoints,
    required_tools: record.metadata.required_tools,
    required_mcp_tools: record.metadata.required_mcp_tools,
    files: record.files,
    validation: record.validation,
    shadowed,
    workspace: record.root?.workspace,
    writable: record.root?.writable ?? false,
    runtime_discoverable: record.runtimeDiscoverable,
  };
}

export async function catalog(
  cwd: string = ".",
  enabledPaths?: Set<string>,
  configured?: string[],
): Promise<SkillInfo[]> {
  const records = await discoverRaw(cwd, configured);
  return resolveEffective(records).map((record) =>
    toSkillInfo(
      record,
      !enabledPaths || enabledPaths.size === 0 || enabledPaths.has(record.sourcePath),
      records
        .filter(
          (other) =>
            other.metadata.name === record.metadata.name && other.skillId !== record.skillId,
        )
        .map((other) => other.source),
    ),
  );
}

export async function findSkill(
  skillId: string,
  cwd?: string,
  configured?: string[],
): Promise<DiscoveredSkill | undefined> {
  return selectSkill(await discoverRaw(cwd, configured), skillId);
}

function selectSkill(records: DiscoveredSkill[], skillId: string): DiscoveredSkill | undefined {
  return (
    records.find((record) => record.skillId === skillId) ??
    resolveEffective(records).find(
      (record) =>
        record.metadata.name === skillId ||
        computeSkillId(record.metadata.name, record.source) === skillId,
    ) ??
    records.find((record) => record.metadata.name === skillId)
  );
}

export async function getSkillInfo(
  skillId: string,
  cwd: string = ".",
  configured?: string[],
): Promise<SkillInfo | null> {
  const record = await findSkill(skillId, cwd, configured);
  return record ? toSkillInfo(record) : null;
}

export type SkillContentResult =
  | { ok: true; content: SkillContent }
  | { ok: false; error: "not-found" | "unavailable" | "too-large" };

/** Exact IDs address individual installs. Names resolve to the effective skill. */
export async function getSkillContent(
  skillId: string,
  cwd?: string,
  configured?: string[],
): Promise<SkillContentResult> {
  const unavailableNames = new Set<string>();
  const records = await discoverRaw(cwd, configured, false, unavailableNames);
  const record = selectSkill(records, skillId);
  if (!record?.root) {
    return { ok: false, error: unavailableNames.has(skillId) ? "unavailable" : "not-found" };
  }
  let content: string;
  try {
    if (!(await isSkillPathSafe(record.root.anchor, record.sourcePath)))
      return { ok: false, error: "unavailable" };
    if ((await lstat(record.sourcePath)).size > MAX_SKILL_BYTES)
      return { ok: false, error: "too-large" };
    content = (await readRegularFile(record.sourcePath, MAX_SKILL_BYTES)).toString("utf8");
  } catch {
    return { ok: false, error: "unavailable" };
  }
  return {
    ok: true,
    content: {
      skill_id: record.skillId,
      name: record.metadata.name,
      digest: createHash("sha256").update(content).digest("hex").slice(0, 16),
      source: record.source as SkillContent["source"],
      location: locationOf(record),
      content,
    },
  };
}

export async function validateDirectory(
  directory: string,
  workspace: string = directory,
): Promise<SkillValidation[]> {
  const path = resolve(directory);
  const records = await scanDir(path, "project", resolve(workspace));
  if (records.length === 0) {
    return [
      {
        valid: false,
        errors: [`no SKILL.md found under ${path}`],
        warnings: [],
        checked_at: now(),
      },
    ];
  }
  return records.map((r) => r.validation);
}
