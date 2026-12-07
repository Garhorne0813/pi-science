import { initialSessionApprovalSchema, piConfigSchema } from "@pi-science/contracts";
import { z } from "zod";
import type { CoreSessionInitialization } from "../../storage/sqlite/core-session-command.js";
/** Lets a client replay session creation using the original session. SQLite
 * records the receipt in the same transaction as the Core session. */
import { createHash } from "node:crypto";
import {
  appendJsonLineUnlocked,
  readJsonLines,
  withFileWriteLock,
  workspaceFile,
} from "../../storage/persistence.js";

import { workspaceIdentity } from "../../support/workspace-identity.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { SESSION_CREATE_RECORD_TTL_MS } from "../../storage/sqlite/core-session-command.js";
const RECORDS_FILE = "session-creates.jsonl";

const initializationSchema = z
  .object({
    config: piConfigSchema.omit({ api_key: true }).strict(),
    approval: initialSessionApprovalSchema,
  })
  .strict();

export type SessionCreationAttempt = {
  keyHash: string;
  resume?: { sessionId: string; initialization: CoreSessionInitialization };
};

type CreationReceipt =
  | { sessionId: string; complete: true }
  | { sessionId: string; complete: false; initialization?: CoreSessionInitialization };

interface SessionCreateRecord {
  idempotency_key: string;
  session_id: string;
  created_at: string;
}

function keyLockFile(cwd: string, key: string): string {
  const digest = createHash("sha256").update(key, "utf8").digest("hex");
  return workspaceFile(cwd, `session-creates/${digest}`);
}

export class SessionCreateRepository {
  constructor(
    private readonly store?: SqliteStateStore,
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = SESSION_CREATE_RECORD_TTL_MS,
  ) {}

  creationKeyHash(key: string): string | undefined {
    return this.store ? createHash("sha256").update(key, "utf8").digest("hex") : undefined;
  }

  /** Serialize one key's lookup-create-remember window; different keys do not block each other. */
  async withKeyLock<T>(cwd: string, key: string, operation: () => Promise<T>): Promise<T> {
    const hash = this.creationKeyHash(key);
    if (this.store && hash) {
      const workspace = workspaceIdentity(cwd);
      return this.store.serializedBounded(
        `session-create:${JSON.stringify([workspace, hash])}`,
        { workspace, hash },
        operation,
      );
    }
    return withFileWriteLock(keyLockFile(cwd, key), operation);
  }

  /** Pending initialization stays reserved, including after the retry window for completed sessions. */
  async find(cwd: string, key: string): Promise<CreationReceipt | null> {
    const hash = this.creationKeyHash(key);
    if (this.store && hash) {
      const row = await this.store.get<{
        session_id: string;
        initialized_at: number | null;
        initialization_json: string | null;
      }>(
        `SELECT session_id, initialized_at, initialization_json FROM session_create_receipts
         WHERE workspace_path = ? AND key_sha256 = ? AND ((initialized_at IS NULL AND initialization_json IS NOT NULL) OR expires_at >= ?)`,
        [workspaceIdentity(cwd), hash, this.now()],
      );
      if (!row) return null;
      if (row.initialized_at !== null) return { sessionId: row.session_id, complete: true };
      const initialization = row.initialization_json
        ? initializationSchema.safeParse(JSON.parse(row.initialization_json)).data
        : undefined;
      return { sessionId: row.session_id, complete: false, initialization };
    }
    const records = await readJsonLines<SessionCreateRecord>(workspaceFile(cwd, RECORDS_FILE));
    const cutoff = this.now() - this.ttlMs;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (!record || record.idempotency_key !== key) continue;
      if (Date.parse(record.created_at) >= cutoff)
        return { sessionId: record.session_id, complete: true };
    }
    return null;
  }

  async remember(cwd: string, key: string, sessionId: string): Promise<void> {
    const hash = this.creationKeyHash(key);
    if (this.store && hash) {
      const now = this.now();
      const completed = await this.store.run(
        `UPDATE session_create_receipts SET initialized_at = ?, expires_at = ?
         WHERE workspace_path = ? AND key_sha256 = ? AND session_id = ? AND initialized_at IS NULL`,
        [now, now + this.ttlMs, workspaceIdentity(cwd), hash, sessionId],
      );
      if (!completed.changes) {
        const receipt = await this.find(cwd, key);
        if (receipt?.sessionId !== sessionId || !receipt.complete)
          throw new Error("Core session creation did not record its receipt");
      }
      return;
    }
    await appendJsonLineUnlocked(workspaceFile(cwd, RECORDS_FILE), {
      idempotency_key: key,
      session_id: sessionId,
      created_at: new Date(this.now()).toISOString(),
    } satisfies SessionCreateRecord);
  }
}
