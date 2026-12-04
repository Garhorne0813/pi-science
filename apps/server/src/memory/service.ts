import {
  parseMemoryInput,
  type MemoryAction,
  type MemoryInput,
  type MemoryOutput,
  type MemoryCommand,
} from "../modules/memory/commands.js";
import { relative } from "node:path";
import { isArtifactSurfaceablePath } from "../runtime/artifacts/artifact-surface-policy.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import {
  contentSchema,
  memoryReference,
  MemoryError,
  type MemoryContext,
  type MemoryRecord,
} from "./schema.js";
import type { SqliteStateStore } from "../storage/sqlite/state-store.js";
import type { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { resolveWorkspaceFile, validateWorkspaceCwd } from "../security/workspace-security.js";
import { readJsonLines, workspaceFile } from "../storage/persistence.js";
import type { AgentSessionRepository } from "../runtime/agent/agent-session-repository.js";
import type { ExecutionRepository } from "../runtime/executions/execution-repository.js";
// Only verifiably invalid evidence can change a record's durable review state.
class StaleMemoryEvidenceError extends MemoryError {}

type ArtifactCatalogEntry = { artifact_id: string; version: number; sha256?: string };

async function readArtifactCatalog(cwd: string, strict: boolean): Promise<ArtifactCatalogEntry[]> {
  const path = workspaceFile(cwd, "artifacts.jsonl");
  if (!strict) return readJsonLines<ArtifactCatalogEntry>(path);
  try {
    // Evidence checks need the whole catalog to distinguish a missing version from a torn write.
    return (await readFile(path, "utf8"))
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as ArtifactCatalogEntry);
  } catch (error) {
    throw new MemoryError("unavailable", "Artifact catalog could not be verified", {
      cause: error,
    });
  }
}

export const LOCAL_OWNER = "local-owner";
export class MemoryService {
  private recallCache = new Map<
    string,
    { key: string; candidates: MemoryOutput<"recall">["records"] }
  >();
  private recallRevision = 0;
  constructor(
    readonly store: SqliteStateStore,
    private readonly workspaces: WorkspaceRepository,
    readonly sessions: Pick<AgentSessionRepository, "findSession" | "messages">,
    readonly executions: Pick<ExecutionRepository, "get" | "list">,
    private readonly durableWrites = true,
  ) {}
  async context(
    cwdValue: string,
    actor: MemoryContext["actor"] = "user",
    sessionId?: string,
  ): Promise<{ cwd: string; context: MemoryContext }> {
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      throw new MemoryError("forbidden", String(error), { cause: error });
    }
    await this.store.start();
    const workspace = await this.workspaces.rememberWorkspace(cwd, {
      touch: false,
    });
    if (sessionId && !(await this.sessions.findSession(cwd, sessionId)))
      throw new MemoryError("not_found", "Session not found in this project");
    return {
      cwd,
      context: {
        ownerId: LOCAL_OWNER,
        projectId: workspace.project_id,
        actor,
        sessionId,
      },
    };
  }
  async command<K extends MemoryAction>(
    ctx: MemoryContext,
    action: K,
    ...args: {} extends MemoryInput<K> ? [input?: MemoryInput<K>] : [input: MemoryInput<K>]
  ): Promise<MemoryOutput<K>> {
    const input = parseMemoryInput(action, args[0] ?? {});
    if (
      action === "settings.update" &&
      !this.durableWrites &&
      ((input as Record<string, unknown>).settings as { enabled?: boolean } | undefined)?.enabled
    )
      throw new MemoryError("conflict", "Memory requires persistent SQLite state");
    const result = await this.store.memory<MemoryOutput<K>>({
      context: ctx,
      action,
      input,
    } as MemoryCommand);
    if (
      [
        "write",
        "delete",
        "restore",
        "archive.batch",
        "pin",
        "approve",
        "reject",
        "settings.update",
        "mark.stale",
        "run.finish",
        "run.apply",
      ].includes(action)
    ) {
      this.recallRevision++;
      this.recallCache.clear();
    }
    return result;
  }
  async recall(cwd: string, ctx: MemoryContext, input: Record<string, unknown>) {
    const session = ctx.sessionId;
    const key =
      typeof input.turnKey === "string"
        ? JSON.stringify([ctx.ownerId, ctx.projectId, input.q, input.turnKey, input.scope])
        : undefined;
    const cached = session && key ? this.recallCache.get(session) : undefined;
    if (cached && cached.key === key) return this.collectRecall(cwd, ctx, cached.candidates);
    const revision = this.recallRevision;
    const { records } = await this.command(ctx, "recall", input);
    if (session && key && revision === this.recallRevision) {
      this.recallCache.delete(session);
      this.recallCache.set(session, { key, candidates: records });
      if (this.recallCache.size > 64)
        this.recallCache.delete(this.recallCache.keys().next().value!);
    }
    return this.collectRecall(cwd, ctx, records);
  }

  private async collectRecall(
    cwd: string,
    ctx: MemoryContext,
    candidates: MemoryOutput<"recall">["records"],
  ) {
    const records: ReturnType<typeof memoryReference>[] = [];
    let coreBudget = 500;
    let relevantBudget = 1500;
    let relevantCount = 0;
    const { pickContent } = await import("./repository.js");
    for (const record of candidates) {
      if (!record.pinned && relevantCount >= 6) break;
      const reference = memoryReference(record);
      const serialized = JSON.stringify(reference).replace(/[<>&]/g, "\\u0000");
      const size = Math.ceil(Buffer.byteLength(serialized, "utf8") / 3);
      if (size > (record.pinned ? coreBudget : relevantBudget)) continue;
      try {
        await this.validateContent(cwd, { ...ctx, actor: "user" }, pickContent(record), {
          requirePinnedMemory: true,
        });
        records.push(reference);
        if (record.pinned) coreBudget -= size;
        else {
          relevantBudget -= size;
          relevantCount++;
        }
      } catch (error) {
        if (!(error instanceof StaleMemoryEvidenceError)) continue;
        await this.command({ ...ctx, actor: "user" }, "mark.stale", {
          id: record.id,
          expectedRevision: record.revision,
          contentHash: record.contentHash,
        }).catch(() => undefined);
      }
    }
    return { records };
  }
  async validateAdoption(cwd: string, ctx: MemoryContext, record: MemoryRecord) {
    if (record.status === "archived") return;
    const { pickContent } = await import("./repository.js");
    await this.validateContent(cwd, ctx, pickContent(record), { requirePinnedMemory: true });
  }

  async applyRun(cwd: string, ctx: MemoryContext, id: string) {
    const run = await this.command(ctx, "run.get", { id });
    if (run.kind !== "dream" || run.status !== "completed")
      throw new MemoryError("conflict", "Only completed organization runs can be applied");
    const verifiedProposals: MemoryInput<"run.apply">["verifiedProposals"] = [];
    for (const { proposal } of run.results ?? []) {
      if (!proposal) continue;
      try {
        await this.validateAdoption(cwd, ctx, proposal.candidate);
      } catch (error) {
        if (!(error instanceof MemoryError)) throw error;
        continue;
      }
      const { id, expectedRevision, contentHash } = proposal;
      verifiedProposals.push({ id, expectedRevision, contentHash });
    }
    return this.command(ctx, "run.apply", { id, verifiedProposals });
  }

  async validateContent(
    cwd: string,
    ctx: MemoryContext,
    input: unknown,
    options: { requirePinnedMemory?: boolean } = {},
  ) {
    return this.validateSources(cwd, ctx, input, options.requirePinnedMemory ?? false, new Set(), {
      remaining: 64,
    });
  }
  private async validateSources(
    cwd: string,
    ctx: MemoryContext,
    input: unknown,
    requirePinned: boolean,
    chain: Set<string>,
    budget: { remaining: number },
  ) {
    const c = contentSchema.parse(input);
    // Use the same canonical root as resolveWorkspaceFile, including Windows
    // short temp paths and junctions, before checking source visibility.
    const projectCwd = await validateWorkspaceCwd(cwd);
    for (const source of c.sources) {
      let sourceCwd = projectCwd;
      if (source.projectId && source.projectId !== ctx.projectId) {
        if (ctx.actor !== "user")
          throw new MemoryError("forbidden", "Source is outside the current authorized project");
        const locations = await this.workspaces.getByProject(source.projectId);
        const location = locations.find((l) => !l.missing_since);
        if (!location) throw new MemoryError("invalid_input", "Source project is unavailable");
        sourceCwd = await validateWorkspaceCwd(location.canonical_path);
      } else source.projectId = ctx.projectId;
      switch (source.kind) {
        case "message": {
          // Message locators are sessionId@messageId. Tools receive the current trusted session automatically.
          const split = source.locator.lastIndexOf("@");
          const sid = split >= 0 ? source.locator.slice(0, split) : ctx.sessionId;
          const id = split >= 0 ? source.locator.slice(split + 1) : source.locator;
          if (
            !sid ||
            !(await this.sessions.findSession(sourceCwd, sid)) ||
            (["agent", "science_review"].includes(ctx.actor) && sid !== ctx.sessionId)
          )
            throw new MemoryError("invalid_input", "Message session outside authorized range");
          const message = (await this.sessions.messages(sourceCwd, sid)).find((m) => m.id === id);
          if (!message) throw new MemoryError("invalid_input", "Message source not found");
          if (c.evidenceLevel === "user_stated" && message.role !== "user")
            throw new StaleMemoryEvidenceError(
              "invalid_input",
              "user_stated evidence must refer to a user message",
            );
          source.locator = `${sid}@${id}`;
          break;
        }
        case "session":
          if (!(await this.sessions.findSession(sourceCwd, source.locator)))
            throw new MemoryError("invalid_input", "Session source not found");
          break;
        case "run":
          if (!(await this.executions.get(sourceCwd, source.locator)))
            throw new MemoryError("invalid_input", "Execution source not found");
          break;
        case "artifact": {
          const artifacts = await readArtifactCatalog(sourceCwd, requirePinned);
          const a = artifacts.find(
            (a) => a.artifact_id === source.locator && String(a.version) === source.version,
          );
          if (!a)
            throw new StaleMemoryEvidenceError(
              "invalid_input",
              "Artifact source requires an existing version",
            );
          if (requirePinned && !source.digest)
            throw new StaleMemoryEvidenceError(
              "conflict",
              "Artifact source requires a recorded digest",
            );
          if (requirePinned && !a.sha256)
            throw new MemoryError("unavailable", "Artifact source digest could not be verified");
          if (source.digest && source.digest !== a.sha256)
            throw new StaleMemoryEvidenceError("conflict", "Artifact source digest changed");
          source.digest = a.sha256;
          break;
        }
        case "file": {
          const path = await resolveWorkspaceFile(sourceCwd, source.locator);
          if (
            !isArtifactSurfaceablePath(source.locator) ||
            !isArtifactSurfaceablePath(relative(sourceCwd, path))
          )
            throw new MemoryError("forbidden", "Private file cannot be a memory source");
          const info = await stat(path).catch((error: unknown) => {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "ENOTDIR")
              throw new StaleMemoryEvidenceError("invalid_input", "Source file not found", {
                cause: error,
              });
            throw error;
          });
          if (!info.isFile() || info.size > 8 * 1024 * 1024)
            throw new StaleMemoryEvidenceError(
              "invalid_input",
              "Source file too large or no longer a regular file",
            );
          const digest = createHash("sha256")
            .update(await readFile(path))
            .digest("hex");
          if (source.digest && source.digest !== digest)
            throw new StaleMemoryEvidenceError(
              "conflict",
              "File evidence changed; create a new revision",
            );
          source.digest = digest;
          break;
        }
        case "memory": {
          const sourceCtx = {
            ...ctx,
            projectId: source.projectId ?? ctx.projectId,
          };
          const { record } = await this.command(sourceCtx, "read", { id: source.locator });
          if (
            record.status !== "active" ||
            (record.reviewRequired &&
              (record.reviewStatus !== "approved" ||
                record.approvedContentHash !== record.contentHash))
          )
            throw new StaleMemoryEvidenceError(
              "conflict",
              "Memory source is not active and accepted",
            );
          if (
            (requirePinned && (!source.version || !source.digest)) ||
            (source.version && source.version !== String(record.revision)) ||
            (source.digest && source.digest !== record.contentHash)
          )
            throw new StaleMemoryEvidenceError(
              "conflict",
              "Memory source version or content changed",
            );
          if (chain.has(record.id) || chain.size >= 8 || --budget.remaining < 0)
            throw new MemoryError("invalid_input", "Cyclic or excessive memory evidence chain");
          const next = new Set(chain);
          next.add(record.id);
          const { pickContent } = await import("./repository.js");
          await this.validateSources(sourceCwd, sourceCtx, pickContent(record), true, next, budget);
          source.version = String(record.revision);
          source.digest = record.contentHash;
          break;
        }
        case "citation":
          throw new MemoryError(
            "invalid_input",
            "Use a local literature file or Artifact as a verifiable citation source",
          );
      }
    }
    return c;
  }
}
export function memoryGrant(cwd: string, sessionId: string, secret: string) {
  const payload = Buffer.from(
    JSON.stringify({ cwd, sessionId, expires: Date.now() + 60000 }),
  ).toString("base64url");
  return payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
}
export function verifyMemoryGrant(
  grant: unknown,
  secret?: string,
): { cwd: string; sessionId: string } {
  if (typeof grant !== "string" || !secret || grant.length > 4096)
    throw new MemoryError("forbidden", "Memory runtime capability required");
  const [payload, sig, extra] = grant.split(".");
  const a = Buffer.from(sig ?? "", "base64url"),
    b = createHmac("sha256", secret)
      .update(payload ?? "")
      .digest();
  if (extra || a.length !== b.length || !timingSafeEqual(a, b))
    throw new MemoryError("forbidden", "Invalid memory capability");
  const v = JSON.parse(Buffer.from(payload!, "base64url").toString());
  if (typeof v.cwd !== "string" || typeof v.sessionId !== "string" || v.expires < Date.now())
    throw new MemoryError("forbidden", "Expired memory capability");
  return { cwd: v.cwd, sessionId: v.sessionId };
}
