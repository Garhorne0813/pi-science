import type { TurnArtifactRecord } from "../../storage/sqlite/event-journal-command.js";
import { withStateStore } from "../../storage/sqlite/standalone-state.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";

export type {
  TurnArtifactItem,
  TurnArtifactRecord,
} from "../../storage/sqlite/event-journal-command.js";

/** Stores the preview metadata for an already materialized workspace turn. */
export class TurnArtifactRepository {
  constructor(private readonly store?: SqliteStateStore) {}

  async append(cwd: string, record: TurnArtifactRecord): Promise<number | null> {
    return withStateStore(this.store, (store) =>
      store.events(workspaceIdentity(cwd), record.session_id, { action: "addTurn", turn: record }),
    );
  }

  async forSession(cwd: string, sessionId: string): Promise<TurnArtifactRecord[]> {
    return withStateStore(this.store, (store) =>
      store.events(workspaceIdentity(cwd), sessionId, { action: "turns" }),
    );
  }

  async nextTurnOrdinal(cwd: string, sessionId: string): Promise<number> {
    return withStateStore(this.store, (store) =>
      store.events(workspaceIdentity(cwd), sessionId, { action: "nextTurn" }),
    );
  }
}

export const turnArtifactRepository = new TurnArtifactRepository();
