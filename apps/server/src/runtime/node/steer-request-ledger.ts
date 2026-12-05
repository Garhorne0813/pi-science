import { createHash, randomUUID } from "node:crypto";
import { withStateStore } from "../../storage/sqlite/standalone-state.js";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import type { SteerDeliveryStatus } from "@pi-science/contracts";

interface SteerRecord {
  content_sha256: string;
  status: Exclude<SteerDeliveryStatus, "pending" | "retryable"> | "reserved" | "dispatching";
  attempt_id: string;
  reserved_until: number | null;
  error_code: string | null;
}

export type ClaimSteerResult =
  | { dispatch: true; attemptId: string }
  | { dispatch: false; status: SteerDeliveryStatus; error_code?: string }
  | { conflict: true };

const RESERVATION_MS = 30_000;
const digest = (message: string) => createHash("sha256").update(message).digest("hex");

type Receipt = { status: SteerDeliveryStatus; error_code?: string; attemptId?: string };

const receiptKey = "workspace_path = ? AND session_id = ? AND client_message_id = ?";
const nowMs = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export class SteerRequestLedger {
  constructor(private readonly stateStore?: SqliteStateStore) {}

  private async read(cwd: string, sessionId: string, clientMessageId: string) {
    return withStateStore(this.stateStore, (store) =>
      store.get<SteerRecord>(
        `SELECT content_sha256, status, attempt_id, reserved_until, error_code
           FROM steer_delivery_receipts WHERE ${receiptKey}`,
        [workspaceIdentity(cwd), sessionId, clientMessageId],
      ),
    );
  }

  private project(record: SteerRecord): Receipt {
    return {
      status:
        record.status === "reserved"
          ? (record.reserved_until ?? 0) > Date.now()
            ? "pending"
            : "retryable"
          : record.status === "dispatching"
            ? "indeterminate"
            : record.status,
      error_code: record.error_code ?? undefined,
      attemptId: record.attempt_id,
    };
  }

  async status(cwd: string, sessionId: string, clientMessageId: string): Promise<Receipt | null> {
    const record = await this.read(cwd, sessionId, clientMessageId);
    return record ? this.project(record) : null;
  }

  async lookup(cwd: string, sessionId: string, clientMessageId: string, message: string) {
    const record = await this.read(cwd, sessionId, clientMessageId);
    if (!record) return null;
    if (record.content_sha256 !== digest(message)) return { conflict: true } as const;
    return this.project(record);
  }

  async reconcile(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    receipt: Receipt,
    queryWorker: () => Promise<{ success: boolean; data?: unknown }>,
    signal?: AbortSignal,
  ): Promise<Receipt> {
    if (receipt.status !== "indeterminate" || signal?.aborted) return receipt;
    const result = await queryWorker().catch(() => null);
    if (
      result?.success &&
      (result.data as { accepted?: boolean } | undefined)?.accepted === true &&
      !signal?.aborted
    ) {
      await this.transition(
        cwd,
        sessionId,
        clientMessageId,
        receipt.attemptId,
        ["dispatching", "indeterminate"],
        "accepted",
        undefined,
        signal,
      );
      return (await this.status(cwd, sessionId, clientMessageId)) ?? receipt;
    }
    return receipt;
  }

  async claim(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    message: string,
    retryRejected = false,
  ): Promise<ClaimSteerResult> {
    const key = [workspaceIdentity(cwd), sessionId, clientMessageId];
    const hash = digest(message);
    const attemptId = randomUUID();
    const now = new Date().toISOString();
    const result = await withStateStore(this.stateStore, (store) =>
      store.run(
        `INSERT INTO steer_delivery_receipts
           (workspace_path, session_id, client_message_id, content_sha256, status, attempt_id,
            reserved_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'reserved', ?, ${nowMs} + ?, ?, ?)
         ON CONFLICT (workspace_path, session_id, client_message_id) DO UPDATE SET
           status = excluded.status, attempt_id = excluded.attempt_id,
           reserved_until = excluded.reserved_until, error_code = NULL, updated_at = excluded.updated_at
         WHERE steer_delivery_receipts.content_sha256 = excluded.content_sha256
           AND ((? AND steer_delivery_receipts.status = 'rejected')
             OR (steer_delivery_receipts.status = 'reserved'
               AND COALESCE(steer_delivery_receipts.reserved_until, 0) <= ${nowMs}))`,
        [...key, hash, attemptId, RESERVATION_MS, now, now, Number(retryRejected)],
      ),
    );
    if (result.changes) return { dispatch: true, attemptId };
    const prior = await this.lookup(cwd, sessionId, clientMessageId, message);
    if (!prior) throw new Error("Steer receipt disappeared after claim");
    if ("conflict" in prior) return prior;
    return { dispatch: false, status: prior.status, error_code: prior.error_code };
  }

  begin(cwd: string, sessionId: string, clientMessageId: string, attemptId: string) {
    return this.transition(cwd, sessionId, clientMessageId, attemptId, ["reserved"], "dispatching");
  }

  release(cwd: string, sessionId: string, clientMessageId: string, attemptId: string) {
    return this.transition(cwd, sessionId, clientMessageId, attemptId, ["reserved"], "reserved");
  }

  settle(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    attemptId: string,
    status: "accepted" | "rejected" | "indeterminate",
    errorCode?: string,
  ) {
    return this.transition(
      cwd,
      sessionId,
      clientMessageId,
      attemptId,
      ["dispatching"],
      status,
      errorCode,
    );
  }

  private async transition(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    attemptId: string | undefined,
    from: SteerRecord["status"][],
    status: SteerRecord["status"],
    errorCode?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!attemptId || signal?.aborted) return false;
    const result = await withStateStore(this.stateStore, (store) =>
      store.run(
        `UPDATE steer_delivery_receipts
            SET status = ?, reserved_until = NULL, error_code = ?, updated_at = ?
          WHERE ${receiptKey} AND attempt_id = ?
            AND status IN (${from.map(() => "?").join(", ")})
            AND (? <> 'dispatching' OR reserved_until > ${nowMs})`,
        [
          status,
          errorCode ?? null,
          new Date().toISOString(),
          workspaceIdentity(cwd),
          sessionId,
          clientMessageId,
          attemptId,
          ...from,
          status,
        ],
      ),
    );
    return result.changes === 1;
  }
}
