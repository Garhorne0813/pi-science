import { readJsonLines, workspaceFile } from "../../storage/persistence.js";
import type {
  EventCommand,
  TurnLifecycleState,
} from "../../storage/sqlite/event-journal-command.js";
import { withStateStore } from "../../storage/sqlite/standalone-state.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import type { ConversationEventHub } from "../events/conversation-event-hub.js";
import {
  diffWorkspaceSnapshots,
  previewKind,
  previewMime,
  snapshotWorkspace,
  type WorkspaceSnapshotEntry,
} from "./workspace-artifact-snapshot.js";

export interface TurnArtifactContext {
  cwd: string;
  turnId?: string;
  turnOrdinal?: number;
  turnBaseline?: Promise<WorkspaceSnapshotEntry[] | null>;
  turnAssistantPartId?: string;
}

/** Workspace walks run outside SQLite. The writer owns the prepared operation,
 * turn ordinal and completion flag across worker/server restarts. */
export class DurableTurnLifecycle {
  private readonly anchors = new Map<string, string>();
  private readonly settling = new Map<string, Promise<boolean>>();

  constructor(
    private readonly events: ConversationEventHub,
    private readonly store?: SqliteStateStore,
  ) {}

  private command<T>(cwd: string, sessionId: string, command: EventCommand): Promise<T> {
    return withStateStore(this.store, (store) =>
      store.events(workspaceIdentity(cwd), sessionId, command),
    );
  }

  async prepare(cwd: string, sessionId: string, operationId: string): Promise<void> {
    if (await this.command(cwd, sessionId, { action: "turnState", operationId })) return;
    const baseline = await snapshotWorkspace(cwd);
    await this.command(cwd, sessionId, { action: "prepareTurn", operationId, baseline });
  }

  async unfinished(cwd: string, sessionId: string, operationId: string): Promise<boolean> {
    const record = await this.command<TurnLifecycleState | null>(cwd, sessionId, {
      action: "turnState",
      operationId,
    });
    return Boolean(record && !record.completed);
  }

  async discardRejected(cwd: string, sessionId: string, operationId: string): Promise<void> {
    await this.command(cwd, sessionId, { action: "discardTurn", operationId });
  }

  async observe(
    cwd: string,
    sessionId: string,
    event: Record<string, unknown>,
    identity?: { turnId: string; turnOrdinal: number },
  ): Promise<boolean> {
    const operationId = typeof event.runId === "string" ? event.runId : "";
    if (!operationId) return false;
    const key = JSON.stringify([workspaceIdentity(cwd), sessionId, operationId]);
    if (event.type === "message.updated") {
      const message = event.message as { id?: string } | undefined;
      const update = event.content as { type?: string } | undefined;
      if (message?.id && ["text_delta", "text", "text_end"].includes(update?.type ?? ""))
        this.anchors.set(key, message.id);
      return false;
    }
    if (event.type === "operation.started") {
      await this.command(cwd, sessionId, {
        action: "startTurn",
        operationId,
        turnId: identity?.turnId,
        turnOrdinal: identity?.turnOrdinal,
      });
      return false;
    }
    if (event.type !== "operation.settled") return false;

    const prior = this.settling.get(key);
    const pending = Promise.resolve(prior)
      .catch(() => undefined)
      .then(() => this.settle(cwd, sessionId, operationId, key, event));
    this.settling.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.settling.get(key) === pending) this.settling.delete(key);
    }
  }

  private async settle(
    cwd: string,
    sessionId: string,
    operationId: string,
    key: string,
    event: Record<string, unknown>,
  ): Promise<boolean> {
    const record = await this.command<TurnLifecycleState | null>(cwd, sessionId, {
      action: "turnState",
      operationId,
    });
    if (!record || record.completed) return false;
    await finishTurnArtifacts(
      this.events,
      {
        cwd,
        turnId: record.turnId,
        turnOrdinal: record.turnOrdinal,
        turnBaseline: Promise.resolve(record.baseline),
        turnAssistantPartId: this.anchors.get(key),
      },
      event,
      sessionId,
    );
    await this.command(cwd, sessionId, { action: "completeTurn", operationId });
    this.anchors.delete(key);
    return true;
  }
}

export async function finishTurnArtifacts(
  events: ConversationEventHub,
  runtime: TurnArtifactContext,
  event: Record<string, unknown>,
  sessionId: string,
): Promise<void> {
  const turnId = runtime.turnId;
  if (!turnId) return;
  runtime.turnId = undefined;
  const baseline = runtime.turnBaseline;
  runtime.turnBaseline = undefined;
  if (!baseline) return;
  const turnOrdinal = runtime.turnOrdinal ?? null;
  const endedAt = new Date().toISOString();
  const lastAssistantPartId = runtime.turnAssistantPartId;
  const before = await baseline;
  const after = await snapshotWorkspace(runtime.cwd);
  if (!after) return;
  const { created, modified } = diffWorkspaceSnapshots(before, after);
  const changed = [...created, ...modified];
  if (changed.length === 0) return;
  const items = await toTurnArtifactItems(runtime.cwd, changed);
  if (items.length === 0) return;
  // The tracked last assistant message id of this turn is the most accurate
  // anchor (PRD: artifact cards must land after the turn's FINAL assistant
  // message). A settled event's own ids may point to an earlier message of
  // a multi-message turn, so they are consulted only as secondary fallbacks.
  const assistantMessageId =
    lastAssistantPartId ??
    (typeof event.assistantMessageId === "string"
      ? event.assistantMessageId
      : typeof event.messageId === "string"
        ? event.messageId
        : null);
  const record = {
    turn_id: turnId,
    session_id: sessionId,
    assistant_message_id: assistantMessageId,
    turn_ordinal: turnOrdinal,
    ended_at: endedAt,
    artifacts: items,
  };
  await events.publishTurnArtifacts(runtime.cwd, record);
}

async function toTurnArtifactItems(
  cwd: string,
  entries: WorkspaceSnapshotEntry[],
): Promise<
  Array<{
    path: string;
    kind: string;
    mime: string;
    size: number;
    artifactId?: string;
    version?: number;
  }>
> {
  let manifests: Array<{ artifact_id?: string; version?: unknown; path?: unknown }> = [];
  try {
    manifests = await readJsonLines<{ artifact_id?: string; version?: unknown; path?: unknown }>(
      workspaceFile(cwd, "artifacts.jsonl"),
    );
  } catch {
    manifests = [];
  }
  const byPath = new Map<string, { artifactId: string; version: number }>();
  for (const manifest of manifests) {
    const path = typeof manifest.path === "string" ? manifest.path : "";
    if (!path || typeof manifest.artifact_id !== "string") continue;
    byPath.set(path, { artifactId: manifest.artifact_id, version: Number(manifest.version ?? 0) });
  }
  return entries
    .map((entry) => {
      const manifest = byPath.get(entry.path);
      return {
        path: entry.path,
        kind: previewKind(entry.path),
        mime: previewMime(entry.path),
        size: entry.size,
        ...(manifest ? { artifactId: manifest.artifactId, version: manifest.version } : {}),
      };
    })
    .sort((a, b) => b.size - a.size)
    .slice(0, 12);
}
