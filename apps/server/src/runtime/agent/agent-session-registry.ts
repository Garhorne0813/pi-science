import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { withStateStore } from "../../storage/sqlite/standalone-state.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";

export type AgentSessionRegistration = {
  backend: "agent-core";
  state: "active" | "deleted";
  target: string;
  purpose?: "conversation" | "subagent" | "research" | "review";
  parentSessionId?: string;
};

type RegistrationRow = Omit<AgentSessionRegistration, "purpose" | "parentSessionId"> & {
  session_id: string;
  purpose: AgentSessionRegistration["purpose"] | null;
  parent_session_id: string | null;
};

const registryQuery = `SELECT session_id, backend, state, target, purpose, parent_session_id
  FROM session_registry WHERE workspace_path = ?`;

function registration(row: RegistrationRow): AgentSessionRegistration {
  return {
    backend: row.backend,
    state: row.state,
    target: row.target,
    ...(row.purpose === null ? {} : { purpose: row.purpose }),
    ...(row.parent_session_id === null ? {} : { parentSessionId: row.parent_session_id }),
  };
}

async function canonicalTarget(target: string): Promise<string> {
  if (!isAbsolute(target)) return target;
  const parent = dirname(target);
  if (parent === target) return target;
  // A cleanup target may already be missing. Canonicalize the nearest
  // existing directory, while keeping the final filename for unlink.
  const canonicalParent = await realpath(parent).catch(() => canonicalTarget(parent));
  return join(canonicalParent, basename(target));
}

/** Durable ownership outlives transcripts, and prevents deleted sessions from reappearing. */
export class AgentSessionRegistry {
  constructor(private readonly stateStore?: SqliteStateStore) {}

  async all(cwd: string): Promise<Record<string, AgentSessionRegistration>> {
    const rows = await withStateStore(this.stateStore, (store) =>
      store.all<RegistrationRow>(registryQuery, [workspaceIdentity(cwd)]),
    );
    return Object.fromEntries(rows.map((row) => [row.session_id, registration(row)]));
  }

  async get(cwd: string, sessionId: string): Promise<AgentSessionRegistration | undefined> {
    const row = await withStateStore(this.stateStore, (store) =>
      store.get<RegistrationRow>(`${registryQuery} AND session_id = ?`, [
        workspaceIdentity(cwd),
        sessionId,
      ]),
    );
    return row ? registration(row) : undefined;
  }

  async register(
    cwd: string,
    sessionId: string,
    target: string,
    ownership?: Pick<AgentSessionRegistration, "purpose" | "parentSessionId">,
  ): Promise<void> {
    const now = new Date().toISOString();
    const storedTarget = await canonicalTarget(target);
    const result = await withStateStore(this.stateStore, (store) =>
      store.run(
        `INSERT INTO session_registry
           (workspace_path, session_id, backend, state, target, purpose, parent_session_id, created_at, updated_at)
         VALUES (?, ?, 'agent-core', 'active', ?, COALESCE(?, 'conversation'), ?, ?, ?)
         ON CONFLICT (workspace_path, session_id) DO UPDATE SET
           target = excluded.target,
           purpose = COALESCE(?, session_registry.purpose, 'conversation'),
           parent_session_id = COALESCE(excluded.parent_session_id, session_registry.parent_session_id),
           updated_at = excluded.updated_at,
           revision = session_registry.revision + 1
         WHERE session_registry.state = 'active'`,
        [
          workspaceIdentity(cwd),
          sessionId,
          storedTarget,
          ownership?.purpose ?? null,
          ownership?.parentSessionId ?? null,
          now,
          now,
          ownership?.purpose ?? null,
        ],
      ),
    );
    if (result.changes === 0) throw new Error("cannot reopen a deleted agent session");
  }

  async markDeleted(cwd: string, sessionId: string, target: string): Promise<void> {
    const now = new Date().toISOString();
    const storedTarget = await canonicalTarget(target);
    await withStateStore(this.stateStore, (store) =>
      store.run(
        `INSERT INTO session_registry
           (workspace_path, session_id, backend, state, target, created_at, updated_at)
         VALUES (?, ?, 'agent-core', 'deleted', ?, ?, ?)
         ON CONFLICT (workspace_path, session_id) DO UPDATE SET
           state = 'deleted', target = excluded.target, updated_at = excluded.updated_at,
           revision = session_registry.revision + 1`,
        [workspaceIdentity(cwd), sessionId, storedTarget, now, now],
      ),
    );
  }
}
