import { createHash, randomUUID } from "node:crypto";
import {
  appendJsonLine,
  readJsonLines,
  withFileWriteLock,
  workspaceFile,
} from "../../storage/persistence.js";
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
  client_message_id: string;
  content_sha256: string;
  status: PromptRequestState;
  updated_at: string;
  server_instance_id: string;
  /** Confirmation was derived from original Worker payload metadata. */
  hash_verified?: true;
  durable_message_id?: string;
  error_code?: string;
  dismissed_at?: string;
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

function requestFile(cwd: string): string {
  return workspaceFile(cwd, "prompt-requests.jsonl");
}

function digestMessage(message: string): string {
  return createHash("sha256").update(message, "utf8").digest("hex");
}

function latestRecord(
  records: PromptRequestRecord[],
  sessionId: string,
  clientMessageId: string,
): PromptRequestRecord | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const row = records[i];
    if (row?.session_id === sessionId && row.client_message_id === clientMessageId) return row;
  }
  return undefined;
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
  ) {}

  /** Serialize prompt admission for one session across server processes, so two
   *  concurrent sends cannot both decide they are the one to dispatch. */
  async withSessionMutationLock<T>(
    cwd: string,
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const sessionKey = createHash("sha256").update(sessionId).digest("hex");
    return withFileWriteLock(workspaceFile(cwd, `prompt-mutations/${sessionKey}`), operation);
  }

  // Call these operations under withSessionMutationLock. Only ledger appends
  // need the shared workspace file lock, so different sessions can read evidence concurrently.
  async prepare(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    message: string,
  ): Promise<PreparePromptResult> {
    const file = requestFile(cwd);
    const contentSha256 = digestMessage(message);
    const latest = new Map<string, PromptRequestRecord>();
    for (const row of await readJsonLines<PromptRequestRecord>(file)) {
      if (row.session_id === sessionId) latest.set(row.client_message_id, row);
    }
    let prior = latest.get(clientMessageId);
    if (prior && prior.content_sha256 !== contentSha256) return { conflict: true };
    if (prior?.status === "persisted" && prior.hash_verified)
      return { dispatch: false, status: asStatus(prior) };

    const blockers =
      !prior || prior.status === "rejected"
        ? [...latest.values()].filter(
            (record) =>
              record.client_message_id !== clientMessageId && this.blocksAdmission(record),
          )
        : [];
    const ids = new Set(blockers.map((record) => record.client_message_id));
    if (prior) ids.add(clientMessageId);
    const evidence = ids.size ? await this.sessions.deliveryEvidence(cwd, sessionId, ids) : null;

    if (prior) {
      prior = await this.reconcile(file, prior, evidence?.get(clientMessageId));
      if (prior.error_code === "client_message_id_conflict") return { conflict: true };
      if (prior.status !== "rejected") return { dispatch: false, status: asStatus(prior) };
    }
    for (const blocker of blockers) {
      const reconciled = await this.reconcile(
        file,
        blocker,
        evidence?.get(blocker.client_message_id),
      );
      if (this.blocksAdmission(reconciled))
        return { busy: true, blocking_client_message_id: blocker.client_message_id };
    }

    const pending = this.newRecord(sessionId, clientMessageId, contentSha256, "pending");
    // Persist intent before IPC. An interrupted delivery keeps its original ID
    // and ambiguity, even when the user later ends the wait.
    await appendJsonLine(file, pending);
    return { dispatch: true, status: asStatus(pending) };
  }

  async update(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    status: Exclude<PromptRequestState, "persisted">,
    details: { error_code?: string } = {},
  ): Promise<PromptRequestStatus | null> {
    const file = requestFile(cwd);
    const prior = latestRecord(
      await readJsonLines<PromptRequestRecord>(file),
      sessionId,
      clientMessageId,
    );
    if (!prior) return null;
    if (prior.status === "persisted") return asStatus(prior);
    return asStatus(await this.appendState(file, prior, status, details));
  }

  async getStatus(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    dismiss = false,
  ): Promise<PromptRequestStatus | null> {
    const file = requestFile(cwd);
    const prior = latestRecord(
      await readJsonLines<PromptRequestRecord>(file),
      sessionId,
      clientMessageId,
    );
    if (!prior) return null;
    if (prior.status === "persisted" && prior.hash_verified) return asStatus(prior);
    const evidence = await this.sessions.deliveryEvidence(
      cwd,
      sessionId,
      new Set([clientMessageId]),
    );
    const current = await this.reconcile(file, prior, evidence.get(clientMessageId));
    if (!dismiss || !this.blocksAdmission(current)) return asStatus(current);
    return asStatus(
      await this.appendState(file, current, "indeterminate", {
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
    file: string,
    record: PromptRequestRecord,
    evidence: SessionDeliveryEvidence[] = [],
  ): Promise<PromptRequestRecord> {
    const [match] = evidence;
    if (match && evidence.length === 1 && match.contentSha256 === record.content_sha256) {
      return this.appendState(file, record, "persisted", {
        durable_message_id: match.durableMessageId,
        hash_verified: true,
      });
    }
    let errorCode: string | undefined;
    if (evidence.length > 1) {
      errorCode = "multiple_durable_messages";
    } else if (match) {
      errorCode = "client_message_id_conflict";
    } else if (record.status === "persisted") {
      errorCode = "durable_delivery_unverified";
    } else if (
      record.status === "rejected" &&
      isPromptDeliveryIndeterminate(record.error_code ?? "")
    ) {
      errorCode = record.error_code;
    } else if (
      record.server_instance_id !== this.serverInstanceId &&
      (record.status === "pending" || record.status === "accepted")
    ) {
      errorCode = "server_restarted_before_confirmation";
    }
    if (errorCode && (record.status !== "indeterminate" || record.error_code !== errorCode)) {
      return this.appendState(file, record, "indeterminate", { error_code: errorCode });
    }
    return record;
  }

  private newRecord(
    sessionId: string,
    clientMessageId: string,
    contentSha256: string,
    status: PromptRequestState,
  ): PromptRequestRecord {
    return {
      session_id: sessionId,
      client_message_id: clientMessageId,
      content_sha256: contentSha256,
      status,
      updated_at: new Date().toISOString(),
      server_instance_id: this.serverInstanceId,
    };
  }

  private async appendState(
    file: string,
    prior: PromptRequestRecord,
    status: PromptRequestState,
    details: Pick<
      PromptRequestRecord,
      "durable_message_id" | "error_code" | "dismissed_at" | "hash_verified"
    >,
  ): Promise<PromptRequestRecord> {
    const next: PromptRequestRecord = {
      ...prior,
      ...details,
      status,
      updated_at: new Date().toISOString(),
      server_instance_id: this.serverInstanceId,
    };
    if (!details.durable_message_id) delete next.durable_message_id;
    if (!details.error_code) delete next.error_code;
    await appendJsonLine(file, next);
    return next;
  }
}
