import { SqliteCoreSessionRepo } from "./sqlite-core-session-repo.js";
import {
  isCoreMutation,
  type CoreSessionMetadata,
} from "../../storage/sqlite/core-session-command.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import { stat } from "node:fs/promises";
import { listWorkspaceSessions, useCurrentSessionHeaders } from "./workspace-session-identity.js";
import { boundedToolDetails } from "../node/message-details.js";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT,
  JsonlSessionRepo,
  NodeExecutionEnv,
  laneConfig,
  operationResult,
  type Session,
  type OperationResultRecord,
  type Entry,
  type JsonlSessionMetadata,
  type LaneConfiguration,
} from "@earendil-works/pi-agent-core/node";
import { AgentSessionRegistry } from "./agent-session-registry.js";
import { modelFailureFrom, modelFailureText, type ModelFailure } from "./model-failure.js";
import { readProject } from "../../project/project-registry.js";
import { metadataRoot } from "../../storage/persistence.js";
import type { SessionStats } from "@pi-science/contracts";
import { appliedRuntimeSettings, contextUsage } from "./agent-runtime-settings.js";
export interface SessionInfoRecord {
  id: string;
  cwd: string;
  project_id: string | null;
  name: null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SessionMessageRecord {
  id: string;
  role: string;
  /** Explicit client send identity persisted on the original Pi user message. */
  client_message_id?: string;
  content: Array<Record<string, unknown>>;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: string | null;
  /** Tool-specific metadata persisted by the agent runtime (e.g. rpiv-todo's task
   *  snapshot). Forwarded to the frontend so read-only panels can rebuild
   *  tool state without live events. Capped: oversized details are dropped. */
  details?: unknown;
  presentation?: Record<string, unknown>;
  presentationRole?: "intermediate" | "final";
  turnStatus?: "completed" | "declined" | "aborted" | "failed";
  turnStartedAt?: string;
  turnEndedAt?: string;
  turnId?: string;
  runId?: string;
  itemId?: string;
  parentItemId?: string;
  revision?: number;
  sequence?: number;
  classificationSource?: "explicit" | "legacy_inferred" | "unknown";
}

export interface SessionMessagePage {
  messages: SessionMessageRecord[];
  next_cursor: string | null;
  has_more: boolean;
  snapshot_version: string;
}

export interface SessionUserMessageIndexEntry {
  id: string;
  text: string;
  timestamp: string | null;
  /** Cursor just after this message; passing it as `before` includes this message in a page. */
  before: string;
}

export interface SessionDeliveryEvidence {
  durableMessageId: string;
  contentSha256?: string;
}

const context = BACKGROUND_CONTEXT;
const PAGE_SIZE = 50;
/** The newest page must start at a turn boundary (a user message), because the
 * conversation UI groups a turn by its user message. A turn longer than this
 * keeps a mid-turn first page rather than paging back forever. */
const FIRST_PAGE_TURN_MAX_MESSAGES = 200;

function messageRole(entry: Entry): string {
  return entry.type === "message" ? String((entry.message as { role?: unknown }).role ?? "") : "";
}

/** Extend the newest page until its oldest entry is the user message that
 * opened the turn, so a page never begins in the middle of a turn. */
function firstPageWindow(entries: Entry[], limit: number): Entry[] {
  let count = Math.min(limit, entries.length);
  while (
    count > 0 &&
    count < entries.length &&
    count < FIRST_PAGE_TURN_MAX_MESSAGES &&
    messageRole(entries[count - 1]!) !== "user"
  )
    count += 1;
  return entries.slice(0, count);
}

/** Message content normalized to the part array the browser protocol expects. */
function messageContent(message: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(message.content)
    ? (message.content as Array<Record<string, unknown>>)
    : typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : [];
}

/** A provider failure persisted as an assistant message with no content at all. */
function modelFailureOf(entry: Entry): ModelFailure | null {
  if (entry.type !== "message") return null;
  const message = entry.message as unknown as Record<string, unknown>;
  return messageContent(message).length === 0 ? modelFailureFrom(message) : null;
}

function asMessage(entry: Entry): SessionMessageRecord | null {
  if (entry.type !== "message") return null;
  const message = entry.message as unknown as Record<string, unknown>;
  const content = messageContent(message);
  // A provider failure is persisted as an assistant message with no content at all; keep the reason
  // visible in history instead of returning an empty array.
  const failure = content.length === 0 ? modelFailureFrom(message) : null;
  return {
    id: entry.id,
    role: String(message.role ?? ""),
    ...(typeof message.client_message_id === "string"
      ? { client_message_id: message.client_message_id }
      : {}),
    content: failure ? [{ type: "text", text: modelFailureText(failure) }] : content,
    ...(typeof message.toolCallId === "string" ? { toolCallId: message.toolCallId } : {}),
    ...(typeof message.toolName === "string" ? { toolName: message.toolName } : {}),
    ...(typeof message.isError === "boolean" ? { isError: message.isError } : {}),
    ...(boundedToolDetails(message.details) === undefined
      ? {}
      : { details: boundedToolDetails(message.details) }),
    ...(message.presentation &&
    typeof message.presentation === "object" &&
    !Array.isArray(message.presentation)
      ? { presentation: message.presentation as Record<string, unknown> }
      : {}),
    ...(message.presentationRole === "intermediate" || message.presentationRole === "final"
      ? { presentationRole: message.presentationRole }
      : {}),
    ...(typeof message.turnId === "string" ? { turnId: message.turnId } : {}),
    ...(typeof message.runId === "string" ? { runId: message.runId } : {}),
    ...(typeof message.itemId === "string" ? { itemId: message.itemId } : {}),
    ...(typeof message.parentItemId === "string" ? { parentItemId: message.parentItemId } : {}),
    ...(typeof message.revision === "number" &&
    Number.isInteger(message.revision) &&
    message.revision >= 0
      ? { revision: message.revision }
      : {}),
    ...(typeof message.sequence === "number" &&
    Number.isInteger(message.sequence) &&
    message.sequence >= 0
      ? { sequence: message.sequence }
      : {}),
    ...(message.classificationSource === "explicit" ||
    message.classificationSource === "legacy_inferred" ||
    message.classificationSource === "unknown"
      ? { classificationSource: message.classificationSource }
      : {}),
    timestamp: new Date(entry.timestamp).toISOString(),
  };
}

/** Associate persisted terminal results by entry ancestry, never by timestamps.
 * Read all ancestors even for a one-message page, so page boundaries do not
 * discard cancellation or accidentally attach it to an earlier turn. */
async function projectMessages(
  session: Session,
  entries: Entry[],
): Promise<SessionMessageRecord[]> {
  const results = await session.scanValues(operationResult(""), context);
  const byEntry = new Map<string, OperationResultRecord>();
  for (const { value: result } of results) {
    if (result.kind !== "run") continue;
    let id = result.tipId;
    const visited = new Set<string>();
    while (id && id !== result.fromTipId && !visited.has(id)) {
      visited.add(id);
      byEntry.set(id, result);
      id = (await session.getEntry(id, context))?.parentId ?? null;
    }
  }
  return entries.flatMap((entry) => {
    const result = byEntry.get(entry.id);
    // A failed attempt stays on the branch so the next attempt can descend from it, but it never
    // entered the model context. Only the entry a run ended on is a failure the user has to see;
    // the durable tip decides, not the loaded page, so paging cannot flip the answer.
    if (result && entry.id !== result.tipId && modelFailureOf(entry)) return [];
    const message = asMessage(entry);
    if (!message) return [];
    return [
      {
        ...message,
        ...(result
          ? {
              turnId: result.operationId,
              runId: result.operationId,
              turnStatus: result.status,
              turnStartedAt: new Date(result.startedAt).toISOString(),
              turnEndedAt: new Date(result.endedAt).toISOString(),
            }
          : {}),
      },
    ];
  });
}

type HistoryMetadata = CoreSessionMetadata | JsonlSessionMetadata;
type HistoryRepository = {
  open(metadata: HistoryMetadata, ctx: typeof context): Promise<Session<HistoryMetadata>>;
  list(): Promise<HistoryMetadata[]>;
  metadata(sessionId: string): Promise<HistoryMetadata | null>;
};

export type SessionLocator = { kind: "sqlite"; id: string } | { kind: "file"; path: string };

async function snapshotVersion(metadata: HistoryMetadata): Promise<string> {
  if ("nextSeq" in metadata) return `${metadata.nextSeq}:${metadata.modifiedAt}`;
  const file = await stat(metadata.path);
  return `${file.size}:${file.mtimeMs}`;
}

/** Read-only projection of AgentHarness v4 sessions into the existing browser history protocol. */
export class AgentSessionRepository {
  constructor(
    private readonly registry = new AgentSessionRegistry(),
    readonly coreStore?: SqliteStateStore,
  ) {}

  private async withRepo<T>(
    cwd: string,
    read: (repo: HistoryRepository) => Promise<T>,
  ): Promise<T> {
    const store = this.coreStore;
    if (store) {
      const workspace = workspaceIdentity(cwd);
      const repo = new SqliteCoreSessionRepo(workspace, (command) => {
        if (isCoreMutation(command)) return Promise.reject(new Error("Core history is read-only"));
        return store.core(workspace, command);
      });
      try {
        return await read(repo);
      } finally {
        await repo.close(context);
      }
    }
    const environment = new NodeExecutionEnv({ cwd });
    const readTextFile = environment.readTextFile.bind(environment);
    environment.readTextFile = async (path, ctx) => {
      const result = await readTextFile(path, ctx);
      // Agent Core repairs a torn JSONL tail on open. A projection can catch
      // a live Worker's append midway; trim only the read snapshot so opening
      // history never truncates the writer's transaction on disk.
      if (!result.ok || !path.endsWith(".jsonl") || result.value.endsWith("\n")) return result;
      const headerEnd = result.value.indexOf("\n");
      if (headerEnd < 0 || JSON.parse(result.value.slice(0, headerEnd)).v !== 4) return result;
      return { ...result, value: result.value.slice(0, result.value.lastIndexOf("\n") + 1) };
    };
    const sessionsRoot = join(metadataRoot(cwd), "agent-sessions");
    useCurrentSessionHeaders(environment, sessionsRoot);
    const repo = new JsonlSessionRepo({ fileSystem: environment, sessionsRoot });
    try {
      const list = () => listWorkspaceSessions(repo, cwd);
      return await read({
        open: (metadata, ctx) => repo.open(metadata as JsonlSessionMetadata, ctx),
        list,
        metadata: async (id) => (await list()).find((item) => item.id === id) ?? null,
      });
    } finally {
      await repo.close(context);
      await environment.cleanup(context);
    }
  }

  async creationPending(cwd: string, sessionId: string): Promise<boolean> {
    return Boolean(
      await this.coreStore?.get(
        "SELECT 1 FROM session_create_receipts WHERE workspace_path = ? AND session_id = ? AND initialization_json IS NOT NULL AND initialized_at IS NULL",
        [workspaceIdentity(cwd), sessionId],
      ),
    );
  }

  async pendingCreationIds(cwd: string): Promise<Set<string>> {
    const rows = await this.coreStore?.all<{ session_id: string }>(
      "SELECT session_id FROM session_create_receipts WHERE workspace_path = ? AND initialization_json IS NOT NULL AND initialized_at IS NULL",
      [workspaceIdentity(cwd)],
    );
    return new Set(rows?.map((row) => row.session_id));
  }

  private async metadata(
    repo: HistoryRepository,
    cwd: string,
    sessionId: string,
    includeInitializing = false,
  ): Promise<HistoryMetadata | undefined> {
    if ((await this.registry.get(cwd, sessionId))?.state === "deleted") return undefined;
    if (!includeInitializing && (await this.creationPending(cwd, sessionId))) return undefined;
    return (await repo.metadata(sessionId)) ?? undefined;
  }

  async configuration(cwd: string, sessionId: string): Promise<LaneConfiguration | null> {
    return this.withRepo(cwd, async (repo) => {
      const metadata = await this.metadata(repo, cwd, sessionId);
      if (!metadata) return null;
      const session = await repo.open(metadata, context);
      try {
        return (await session.getValue(laneConfig("main"), context))?.value ?? null;
      } finally {
        await session.close(context);
      }
    });
  }

  async findSession(
    cwd: string,
    sessionId: string,
    options: { includeInitializing?: boolean } = {},
  ): Promise<SessionLocator | null> {
    if (this.coreStore) {
      return this.withRepo(cwd, async (repo) =>
        (await this.metadata(repo, cwd, sessionId, options.includeInitializing))
          ? { kind: "sqlite", id: sessionId }
          : null,
      );
    }
    const path = await this.findPath(cwd, sessionId);
    return path ? { kind: "file", path } : null;
  }

  /** Filesystem path for the legacy fixture and standalone repository. */
  async findPath(cwd: string, sessionId: string): Promise<string | null> {
    return this.withRepo(cwd, async (repo) => {
      const row = await this.metadata(repo, cwd, sessionId);
      return row && "path" in row ? row.path : null;
    });
  }

  async deleteCore(cwd: string, sessionId: string): Promise<void> {
    if (!this.coreStore) throw new Error("SQLite Core storage is unavailable");
    await this.coreStore.core(workspaceIdentity(cwd), { action: "delete", sessionId });
  }

  async runtimeState(cwd: string, sessionId: string) {
    return this.withRepo(cwd, async (repo) => {
      const metadata = await this.metadata(repo, cwd, sessionId);
      if (!metadata) throw new Error("agent session not found");
      const session = await repo.open(metadata, context);
      try {
        const applied = (await session.getValue(appliedRuntimeSettings, context))?.value;
        const branch = await session.branch("main", context);
        return {
          ...(await contextUsage(
            (await branch?.findEntries({ order: "oldestFirst" }, context)) ?? [],
            applied?.contextWindow ?? null,
          )),
          compaction_enabled: applied?.compaction.enabled,
          compaction_threshold_percent: applied?.thresholdPercent ?? null,
        };
      } finally {
        await session.close(context);
      }
    });
  }

  async list(cwd: string): Promise<SessionInfoRecord[]> {
    const project = await readProject(cwd);
    const registered = await this.registry.all(cwd);
    return this.withRepo(cwd, async (repo) =>
      (await repo.list())
        .filter((item) => {
          const owner = Object.hasOwn(registered, item.id) ? registered[item.id] : undefined;
          return (
            owner?.state !== "deleted" &&
            (owner ? (owner.purpose ?? "conversation") === "conversation" : !item.parentSessionId)
          );
        })
        .map((item) => ({
          id: item.id,
          cwd,
          project_id: project?.id ?? null,
          name: null,
          created_at: new Date(item.createdAt).toISOString(),
          updated_at: new Date(item.modifiedAt).toISOString(),
        }))
        .sort(
          (left, right) =>
            right.updated_at.localeCompare(left.updated_at) || right.id.localeCompare(left.id),
        ),
    );
  }

  async messages(cwd: string, sessionId: string): Promise<SessionMessageRecord[]> {
    return this.withRepo(cwd, async (repo) => {
      const metadata = await this.metadata(repo, cwd, sessionId);
      if (!metadata) return [];
      const session = await repo.open(metadata, context);
      try {
        return await projectMessages(session, await session.findEntries({ order: "asc" }, context));
      } finally {
        await session.close(context);
      }
    });
  }

  async deliveryEvidence(
    cwd: string,
    sessionId: string,
    clientMessageIds: ReadonlySet<string>,
  ): Promise<Map<string, SessionDeliveryEvidence[]>> {
    const evidence = new Map<string, SessionDeliveryEvidence[]>();
    const workspace = workspaceIdentity(cwd);
    const entries = this.coreStore
      ? await this.coreStore.core<Entry[]>(workspace, {
          action: "deliveries",
          sessionId,
          ids: [...clientMessageIds],
        })
      : await this.withRepo(cwd, async (repo) => {
          const metadata = await this.metadata(repo, cwd, sessionId);
          if (!metadata) return [];
          const session = await repo.open(metadata, context);
          try {
            return await session.findEntries({ type: "message" }, context);
          } finally {
            await session.close(context);
          }
        });
    for (const entry of entries) {
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      const { client_message_id: id, prompt_content_sha256: contentSha256 } = entry.message;
      if (!id || !clientMessageIds.has(id)) continue;
      const matches = evidence.get(id) ?? [];
      matches.push({ durableMessageId: entry.id, contentSha256 });
      evidence.set(id, matches);
    }
    return evidence;
  }

  async stats(cwd: string, sessionId: string): Promise<SessionStats | null> {
    return this.withRepo(cwd, async (repo) => {
      const metadata = await this.metadata(repo, cwd, sessionId);
      if (!metadata) return null;
      const session = await repo.open(metadata, context);
      try {
        const [entries, totals] = await Promise.all([
          session.findEntries({ type: "message" }, context),
          session.getStats(context),
        ]);
        const messages = entries.flatMap((entry) => asMessage(entry) ?? []);
        const userMessages = messages.filter((message) => message.role === "user").length;
        const assistantMessages = messages.filter((message) => message.role === "assistant").length;
        const toolResults = messages.filter((message) => message.role === "toolResult").length;
        const toolCalls = messages
          .filter((message) => message.role === "assistant")
          .flatMap((message) => message.content)
          .filter((part) => part.type === "toolCall").length;
        const usage = totals.usage;
        return {
          userMessages,
          assistantMessages,
          toolCalls,
          toolResults,
          totalMessages: messages.length,
          tokens: {
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            total: usage.totalTokens,
          },
          cost: usage.cost.total,
        };
      } finally {
        await session.close(context);
      }
    });
  }

  async messagesPage(
    cwd: string,
    sessionId: string,
    options: { before?: string; limit?: number } = {},
  ): Promise<SessionMessagePage> {
    const limit = options.limit ?? PAGE_SIZE;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("history limit must be between 1 and 100");
    let cursor: { seq: number } | undefined;
    if (options.before) {
      try {
        const decoded = JSON.parse(Buffer.from(options.before, "base64url").toString("utf8")) as {
          v?: unknown;
          s?: unknown;
        };
        if (decoded.v !== 4 || !Number.isSafeInteger(decoded.s) || Number(decoded.s) < 1)
          throw new Error();
        cursor = { seq: Number(decoded.s) };
      } catch {
        throw new Error("invalid history cursor");
      }
    }
    return this.withRepo(cwd, async (repo) => {
      const metadata = await this.metadata(repo, cwd, sessionId);
      if (!metadata)
        return { messages: [], next_cursor: null, has_more: false, snapshot_version: "0:0" };
      const session = await repo.open(metadata, context);
      try {
        const [entries, version] = await Promise.all([
          session.findEntries(
            {
              type: "message",
              order: "desc",
              limit: cursor ? limit + 1 : FIRST_PAGE_TURN_MAX_MESSAGES + 1,
              cursor,
            },
            context,
          ),
          snapshotVersion(metadata),
        ]);
        const page = cursor ? entries.slice(0, limit) : firstPageWindow(entries, limit);
        const selected = page.reverse();
        const oldest = selected[0];
        return {
          messages: await projectMessages(session, selected),
          next_cursor:
            entries.length > page.length && oldest
              ? Buffer.from(JSON.stringify({ v: 4, s: oldest.seq })).toString("base64url")
              : null,
          has_more: entries.length > page.length,
          snapshot_version: version,
        };
      } finally {
        await session.close(context);
      }
    });
  }

  async userMessageIndex(
    cwd: string,
    sessionId: string,
  ): Promise<{ messages: SessionUserMessageIndexEntry[]; snapshot_version: string }> {
    return this.withRepo(cwd, async (repo) => {
      const metadata = await this.metadata(repo, cwd, sessionId);
      if (!metadata) return { messages: [], snapshot_version: "0:0" };
      const session = await repo.open(metadata, context);
      try {
        const [entries, version] = await Promise.all([
          session.findEntries({ type: "message", order: "asc" }, context),
          snapshotVersion(metadata),
        ]);
        return {
          messages: entries.flatMap((entry) => {
            const message = asMessage(entry);
            if (!message) return [];
            if (message.role !== "user") return [];
            const text = message.content
              .filter((part) => part.type === "text")
              .map((part) => String(part.text ?? ""))
              .join("\n");
            if (!text) return [];
            return [
              {
                id: message.id,
                text,
                timestamp: message.timestamp ?? null,
                before: Buffer.from(JSON.stringify({ v: 4, s: entry.seq + 1 })).toString(
                  "base64url",
                ),
              },
            ];
          }),
          snapshot_version: version,
        };
      } finally {
        await session.close(context);
      }
    });
  }
}

export const sessionRepository = new AgentSessionRepository();
