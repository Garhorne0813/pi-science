import { ApplicationError } from "../../modules/application-error.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";

interface SessionTitleRecord {
  session_id: string;
  title: string;
  revision: number;
  deleted: number;
}

/** Who asked for a title. A manual request is the user asking for one, so it
 *  outranks an automatic request that started earlier. */
export type TitleSource = "automatic" | "manual";

/** One generation's place in the session's start order. */
export interface TitleClaim {
  seq: number;
  source: TitleSource;
}

/** True when `claim` may replace a title that `other` wrote: a manual request
 *  always beats an automatic one, and between equals the later start wins. */
function outranks(claim: TitleClaim, other: TitleClaim): boolean {
  return claim.source === other.source ? claim.seq > other.seq : claim.source === "manual";
}

function titleKey(cwd: string, sessionId: string): string {
  return `session-title:${JSON.stringify([cwd, sessionId])}`;
}

export class SessionTitleRepository {
  /** Start order of title generations. Kept in memory because a generation lives
   *  only for one request: the stored revision says who wrote last, not who
   *  asked last. */
  private nextSeq = new Map<string, number>();
  private newestStart = new Map<string, Record<TitleSource, number>>();
  // A successful Core deletion can precede a rejected SQLite tombstone.
  private readonly pendingDeletes = new Set<string>();

  constructor(private readonly store: SqliteStateStore) {}

  async getTitles(cwd: string): Promise<Map<string, string>> {
    const workspace = workspaceIdentity(cwd);
    const rows = await this.store.all<SessionTitleRecord>(
      "SELECT session_id, title FROM session_titles WHERE workspace_path = ? AND deleted = 0 AND title <> ''",
      [workspace],
    );
    return new Map(
      rows
        .filter(({ session_id }) => !this.pendingDeletes.has(titleKey(workspace, session_id)))
        .map(({ session_id, title }) => [session_id, title]),
    );
  }

  private read(workspace: string, sessionId: string) {
    return this.store.get<SessionTitleRecord>(
      "SELECT session_id, title, revision, deleted FROM session_titles WHERE workspace_path = ? AND session_id = ?",
      [workspace, sessionId],
    );
  }

  async getTitleEntry(
    cwd: string,
    sessionId: string,
  ): Promise<{ title: string; revision: number } | null> {
    const workspace = workspaceIdentity(cwd);
    const key = titleKey(workspace, sessionId);
    return this.store.serializedBounded(key, { workspace, sessionId }, async () => {
      if (this.pendingDeletes.has(key)) return null;
      const current = await this.read(workspace, sessionId);
      return current && !current.deleted
        ? { title: current.title, revision: current.revision }
        : null;
    });
  }

  async setTitle(cwd: string, sessionId: string, title: string): Promise<void> {
    const workspace = workspaceIdentity(cwd);
    const key = titleKey(workspace, sessionId);
    return this.store.serializedBounded(key, { workspace, sessionId, title }, async () => {
      if (this.pendingDeletes.has(key))
        throw new ApplicationError("not_found", "session_not_found", "Session was deleted");
      const result = await this.store.run(
        `
        INSERT INTO session_titles (workspace_path, session_id, title, revision, updated_at)
        VALUES (?, ?, ?, 1, ?)
        ON CONFLICT (workspace_path, session_id) DO UPDATE SET
          title = excluded.title, revision = session_titles.revision + 1, updated_at = excluded.updated_at
        WHERE session_titles.deleted = 0
      `,
        [workspace, sessionId, title, new Date().toISOString()],
      );
      if (!result.changes)
        throw new ApplicationError("not_found", "session_not_found", "Session was deleted");
    });
  }

  /** Store a derived title only when the session has none. */
  async createTitle(
    cwd: string,
    sessionId: string,
    title: string,
  ): Promise<{ applied: boolean; title: string }> {
    const workspace = workspaceIdentity(cwd);
    const key = titleKey(workspace, sessionId);
    return this.store.serializedBounded(key, { workspace, sessionId, title }, async () => {
      if (this.pendingDeletes.has(key))
        throw new ApplicationError("not_found", "session_not_found", "Session was deleted");
      const result = await this.store.run(
        `
        INSERT INTO session_titles (workspace_path, session_id, title, revision, updated_at)
        VALUES (?, ?, ?, 1, ?)
        ON CONFLICT (workspace_path, session_id) DO UPDATE SET
          title = excluded.title, revision = session_titles.revision + 1, updated_at = excluded.updated_at
        WHERE session_titles.deleted = 0 AND session_titles.title = ''
      `,
        [workspace, sessionId, title, new Date().toISOString()],
      );
      if (result.changes) return { applied: true, title };
      const current = await this.read(workspace, sessionId);
      if (!current || current.deleted)
        throw new ApplicationError("not_found", "session_not_found", "Session was deleted");
      return { applied: false, title: current.title };
    });
  }

  /** Claim a place in the session's generation order before the model runs, so
   *  a manual request that starts second still wins when it finishes first. */
  beginGeneration(cwd: string, sessionId: string, source: TitleSource): TitleClaim {
    const key = titleKey(workspaceIdentity(cwd), sessionId);
    const seq = (this.nextSeq.get(key) ?? 0) + 1;
    this.nextSeq.set(key, seq);
    const started = this.newestStart.get(key) ?? { automatic: 0, manual: 0 };
    this.newestStart.set(key, { ...started, [source]: seq });
    return { seq, source };
  }

  /** True when a request that started after this claim beats it. */
  private outranked(key: string, claim: TitleClaim): boolean {
    const started = this.newestStart.get(key);
    if (!started) return false;
    return (
      (started.manual > claim.seq && outranks({ seq: started.manual, source: "manual" }, claim)) ||
      (started.automatic > claim.seq &&
        outranks({ seq: started.automatic, source: "automatic" }, claim))
    );
  }

  async commitGeneratedTitle(
    cwd: string,
    sessionId: string,
    title: string,
    claim: TitleClaim,
    expected: number,
    guard?: () => Promise<boolean>,
  ): Promise<{ applied: boolean; revision: number; reason?: "stale" | "gone" }> {
    const workspace = workspaceIdentity(cwd);
    const key = titleKey(workspace, sessionId);
    return this.store.serializedBounded(
      key,
      { workspace, sessionId, title, claim, expected },
      async () => {
        const current = await this.read(workspace, sessionId);
        const revision = current?.revision ?? 0;
        if (current?.deleted || this.pendingDeletes.has(key))
          return { applied: false, revision, reason: "gone" };
        if (revision !== expected || this.outranked(key, claim))
          return { applied: false, revision, reason: "stale" };
        if (guard && !(await guard())) return { applied: false, revision, reason: "gone" };
        // A new generation may start during the guard. A manual write or delete
        // after the read is fenced by the SQL statement, even across repositories.
        if (this.outranked(key, claim)) return { applied: false, revision, reason: "stale" };
        const timestamp = new Date().toISOString();
        const result =
          expected === 0
            ? await this.store.run(
                `
            INSERT INTO session_titles (workspace_path, session_id, title, revision, updated_at)
            VALUES (?, ?, ?, 1, ?) ON CONFLICT (workspace_path, session_id) DO NOTHING
          `,
                [workspace, sessionId, title, timestamp],
              )
            : await this.store.run(
                `
            UPDATE session_titles SET title = ?, revision = revision + 1, updated_at = ?
            WHERE workspace_path = ? AND session_id = ? AND revision = ? AND deleted = 0
          `,
                [title, timestamp, workspace, sessionId, expected],
              );
        if (result.changes) return { applied: true, revision: expected + 1 };
        const latest = await this.read(workspace, sessionId);
        return {
          applied: false,
          revision: latest?.revision ?? 0,
          reason: latest?.deleted ? "gone" : "stale",
        };
      },
    );
  }

  /** Fence title writes from Core deletion until the SQLite tombstone is acknowledged. */
  async deleteSession<T extends { success: boolean }>(
    cwd: string,
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const workspace = workspaceIdentity(cwd);
    const key = titleKey(workspace, sessionId);
    return this.store.serializedBounded(key, { workspace, sessionId }, async () => {
      if (this.pendingDeletes.has(key)) await this.deleteTitle(workspace, sessionId);
      const result = await operation();
      if (result.success) await this.deleteTitle(workspace, sessionId);
      return result;
    });
  }

  async deleteTitle(cwd: string, sessionId: string): Promise<void> {
    const workspace = workspaceIdentity(cwd);
    const key = titleKey(workspace, sessionId);
    this.pendingDeletes.add(key);
    await this.store.run(
      `
      INSERT INTO session_titles (workspace_path, session_id, title, revision, updated_at, deleted)
      VALUES (?, ?, '', 1, ?, 1)
      ON CONFLICT (workspace_path, session_id) DO UPDATE SET
        title = '', revision = session_titles.revision + 1, updated_at = excluded.updated_at, deleted = 1
      WHERE session_titles.deleted = 0
    `,
      [workspace, sessionId, new Date().toISOString()],
    );
    this.pendingDeletes.delete(key);
    this.nextSeq.delete(key);
    this.newestStart.delete(key);
  }
}
