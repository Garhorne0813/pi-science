import { createHash, randomUUID } from "node:crypto";
import { ApplicationError } from "../../modules/application-error.js";
import { withFileWriteLock, workspaceFile } from "../../storage/persistence.js";
import { withStateStore } from "../../storage/sqlite/standalone-state.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import type {
  AgentSessionRepository,
  SessionDeliveryEvidence,
} from "../agent/agent-session-repository.js";

export type PromptRequestState =
  | "pending"
  | "accepted"
  | "persisted"
  | "rejected"
  | "indeterminate";

export interface PromptRequestStatus {
  status: PromptRequestState;
  client_message_id: string;
  durable_message_id?: string;
  error_code?: string;
  dismissed_at?: string;
}

interface PromptRequestRecord {
  session_id: string;
  revision: number;
  client_message_id: string;
  content_sha256: string;
  status: PromptRequestState;
  updated_at: string;
  server_instance_id: string;
  durable_message_id: string | null;
  error_code: string | null;
  dismissed_at: string | null;
}

export type PreparePromptResult =
  | { dispatch: true; status: PromptRequestStatus }
  | { dispatch: false; status: PromptRequestStatus }
  | { busy: true; blocking_client_message_id: string }
  | { conflict: true };

const SERVER_INSTANCE_ID = randomUUID();
const INDETERMINATE_CODES = new Set([
  "timeout",
  "process_closed",
  "process_exit",
  "write_failed",
  "spawn_failed",
  "runtime_command_failed",
  "internal_error",
  "agent_runtime_error",
  "worker_error",
]);

export function isPromptDeliveryIndeterminate(code: string): boolean {
  return INDETERMINATE_CODES.has(code);
}

const receiptKey = "workspace_path = ? AND session_id = ? AND client_message_id = ?";
const blockingReceipt =
  "dismissed_at IS NULL AND status IN ('pending', 'accepted', 'indeterminate')";

function digestMessage(message: string): string {
  return createHash("sha256").update(message, "utf8").digest("hex");
}

function asStatus(record: PromptRequestRecord): PromptRequestStatus {
  return {
    status: record.status,
    client_message_id: record.client_message_id,
    ...(record.durable_message_id ? { durable_message_id: record.durable_message_id } : {}),
    ...(record.error_code ? { error_code: record.error_code } : {}),
    ...(record.dismissed_at ? { dismissed_at: record.dismissed_at } : {}),
  };
}

/** Durable idempotency ledger for a workspace. It stores only the content
 *  digest and delivery metadata; prompt text stays in the agent transcript. */
export class PromptRequestRepository {
  constructor(
    private readonly sessions: Pick<AgentSessionRepository, "deliveryEvidence">,
    private readonly serverInstanceId: string = SERVER_INSTANCE_ID,
    private readonly stateStore?: SqliteStateStore,
  ) {}

  /** Serialize evidence reconciliation around IPC for one session.
   * The database also checks admission and revision on every state change. */
  async withSessionMutationLock<T>(
    cwd: string,
    sessionId: string,
    operation: () => Promise<T>,
    payload: unknown = undefined,
  ): Promise<T> {
    const workspace = workspaceIdentity(cwd);
    if (this.stateStore)
      return this.stateStore.serializedBounded(
        `prompt:${JSON.stringify([workspace, sessionId])}`,
        payload,
        operation,
      );
    const sessionKey = createHash("sha256").update(sessionId).digest("hex");
    return withFileWriteLock(workspaceFile(workspace, `prompt-mutations/${sessionKey}`), operation);
  }

  // Call these operations under withSessionMutationLock. Different sessions
  // can read Core evidence concurrently.
  async prepare(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    message: string,
  ): Promise<PreparePromptResult> {
    const workspace = workspaceIdentity(cwd);
    const contentSha256 = digestMessage(message);
    let prior = await this.read(workspace, sessionId, clientMessageId);
    if (prior && prior.content_sha256 !== contentSha256) return { conflict: true };
    if (prior?.status === "persisted") return { dispatch: false, status: asStatus(prior) };

    const blockers =
      !prior || prior.status === "rejected"
        ? await withStateStore(this.stateStore, (store) =>
            store.all<PromptRequestRecord>(
              `SELECT * FROM prompt_delivery_receipts
                 WHERE workspace_path = ? AND session_id = ? AND client_message_id <> ?
                   AND ${blockingReceipt}
                 ORDER BY created_at, client_message_id`,
              [workspace, sessionId, clientMessageId],
            ),
          )
        : [];
    const ids = new Set(blockers.map((record) => record.client_message_id));
    if (prior) ids.add(clientMessageId);
    const evidence = ids.size ? await this.sessions.deliveryEvidence(cwd, sessionId, ids) : null;

    if (prior) {
      prior = await this.reconcile(workspace, prior, evidence?.get(clientMessageId));
      if (prior.error_code === "client_message_id_conflict") return { conflict: true };
      if (prior.status !== "rejected") return { dispatch: false, status: asStatus(prior) };
    }
    for (const blocker of blockers) {
      const reconciled = await this.reconcile(
        workspace,
        blocker,
        evidence?.get(blocker.client_message_id),
      );
      if (this.blocksAdmission(reconciled))
        return { busy: true, blocking_client_message_id: blocker.client_message_id };
    }

    // Persist intent and verify admission before IPC. An interrupted delivery
    // keeps its original ID and ambiguity, including after dismissal.
    const now = new Date().toISOString();
    const result = await withStateStore(this.stateStore, (store) =>
      store.run(
        `INSERT INTO prompt_delivery_receipts
           (workspace_path, session_id, client_message_id, content_sha256, status,
            server_instance_id, created_at, updated_at)
         SELECT ?, ?, ?, ?, 'pending', ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM prompt_delivery_receipts
              WHERE workspace_path = ? AND session_id = ? AND client_message_id <> ?
                AND ${blockingReceipt}
           )
         ON CONFLICT (workspace_path, session_id, client_message_id) DO UPDATE SET
           status = excluded.status, server_instance_id = excluded.server_instance_id,
           updated_at = excluded.updated_at, durable_message_id = NULL, error_code = NULL,
           dismissed_at = NULL, revision = prompt_delivery_receipts.revision + 1
         WHERE prompt_delivery_receipts.status = 'rejected'
           AND prompt_delivery_receipts.revision = ?
           AND prompt_delivery_receipts.content_sha256 = excluded.content_sha256`,
        [
          workspace,
          sessionId,
          clientMessageId,
          contentSha256,
          this.serverInstanceId,
          now,
          now,
          workspace,
          sessionId,
          clientMessageId,
          prior?.revision ?? 0,
        ],
      ),
    );
    if (result.changes)
      return { dispatch: true, status: { status: "pending", client_message_id: clientMessageId } };

    const current = await this.read(workspace, sessionId, clientMessageId);
    if (current && current.content_sha256 !== contentSha256) return { conflict: true };
    if (current && current.status !== "rejected")
      return { dispatch: false, status: asStatus(current) };
    const blocker = await withStateStore(this.stateStore, (store) =>
      store.get<Pick<PromptRequestRecord, "client_message_id">>(
        `SELECT client_message_id FROM prompt_delivery_receipts
           WHERE workspace_path = ? AND session_id = ? AND client_message_id <> ?
             AND ${blockingReceipt}
           ORDER BY created_at, client_message_id LIMIT 1`,
        [workspace, sessionId, clientMessageId],
      ),
    );
    if (blocker) return { busy: true, blocking_client_message_id: blocker.client_message_id };
    if (current) return { dispatch: false, status: asStatus(current) };
    // A concurrent mutation dismissed the blocker between the guarded insert
    // and the diagnostic read. This operation made no handoff.
    throw new ApplicationError(
      "conflict",
      "prompt_admission_changed",
      "Prompt admission changed; retry this request",
    );
  }

  async update(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    status: Exclude<PromptRequestState, "persisted">,
    details: { error_code?: string } = {},
  ): Promise<PromptRequestStatus | null> {
    const workspace = workspaceIdentity(cwd);
    const prior = await this.read(workspace, sessionId, clientMessageId);
    if (!prior) return null;
    if (prior.status === "persisted") return asStatus(prior);
    return asStatus(await this.writeState(workspace, prior, status, details));
  }

  async getStatus(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    dismiss = false,
  ): Promise<PromptRequestStatus | null> {
    const workspace = workspaceIdentity(cwd);
    const prior = await this.read(workspace, sessionId, clientMessageId);
    if (!prior) return null;
    if (prior.status === "persisted") return asStatus(prior);
    const evidence = await this.sessions.deliveryEvidence(
      cwd,
      sessionId,
      new Set([clientMessageId]),
    );
    const current = await this.reconcile(workspace, prior, evidence.get(clientMessageId));
    if (!dismiss || !this.blocksAdmission(current)) return asStatus(current);
    return asStatus(
      await this.writeState(workspace, current, "indeterminate", {
        error_code: current.error_code ?? "confirmation_dismissed",
        dismissed_at: new Date().toISOString(),
      }),
    );
  }

  private blocksAdmission(record: PromptRequestRecord): boolean {
    return (
      !record.dismissed_at &&
      (record.status === "pending" ||
        record.status === "accepted" ||
        record.status === "indeterminate")
    );
  }

  private async reconcile(
    workspace: string,
    record: PromptRequestRecord,
    evidence: SessionDeliveryEvidence[] = [],
  ): Promise<PromptRequestRecord> {
    const [match] = evidence;
    if (match && evidence.length === 1 && match.contentSha256 === record.content_sha256) {
      return this.writeState(workspace, record, "persisted", {
        durable_message_id: match.durableMessageId,
      });
    }
    let errorCode: string | undefined;
    if (evidence.length > 1) {
      errorCode = "multiple_durable_messages";
    } else if (match) {
      errorCode = "client_message_id_conflict";
    } else if (
      record.status === "rejected" &&
      isPromptDeliveryIndeterminate(record.error_code ?? "")
    ) {
      errorCode = record.error_code ?? undefined;
    } else if (
      record.server_instance_id !== this.serverInstanceId &&
      (record.status === "pending" || record.status === "accepted")
    ) {
      errorCode = "server_restarted_before_confirmation";
    }
    if (errorCode && (record.status !== "indeterminate" || record.error_code !== errorCode)) {
      return this.writeState(workspace, record, "indeterminate", { error_code: errorCode });
    }
    return record;
  }

  private async read(workspace: string, sessionId: string, clientMessageId: string) {
    return withStateStore(this.stateStore, (store) =>
      store.get<PromptRequestRecord>(`SELECT * FROM prompt_delivery_receipts WHERE ${receiptKey}`, [
        workspace,
        sessionId,
        clientMessageId,
      ]),
    );
  }

  private async writeState(
    workspace: string,
    prior: PromptRequestRecord,
    status: PromptRequestState,
    details: { durable_message_id?: string; error_code?: string; dismissed_at?: string },
  ): Promise<PromptRequestRecord> {
    const next: PromptRequestRecord = {
      ...prior,
      status,
      durable_message_id: details.durable_message_id ?? null,
      error_code: details.error_code ?? null,
      dismissed_at: details.dismissed_at ?? prior.dismissed_at,
      updated_at: new Date().toISOString(),
      server_instance_id: this.serverInstanceId,
      revision: prior.revision + 1,
    };
    const result = await withStateStore(this.stateStore, (store) =>
      store.run(
        `UPDATE prompt_delivery_receipts
            SET status = ?, durable_message_id = ?, error_code = ?, dismissed_at = ?,
                updated_at = ?, server_instance_id = ?, revision = ?
          WHERE ${receiptKey} AND revision = ? AND status <> 'persisted'`,
        [
          next.status,
          next.durable_message_id,
          next.error_code,
          next.dismissed_at,
          next.updated_at,
          next.server_instance_id,
          next.revision,
          workspace,
          prior.session_id,
          prior.client_message_id,
          prior.revision,
        ],
      ),
    );
    if (result.changes) return next;
    return (await this.read(workspace, prior.session_id, prior.client_message_id)) ?? prior;
  }
}
