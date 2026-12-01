import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withFileWriteLock, workspaceFile, writeJsonAtomic } from "../../storage/persistence.js";
import type { SteerDeliveryStatus } from "@pi-science/contracts";

interface SteerRecord {
  session_id: string;
  client_message_id: string;
  content_sha256: string;
  status: Exclude<SteerDeliveryStatus, "pending"> | "reserved" | "dispatching";
  attempt_id?: string;
  reserved_until?: number;
  error_code?: string;
}

export type ClaimSteerResult =
  | { dispatch: true; attemptId: string }
  | { dispatch: false; status: SteerDeliveryStatus; error_code?: string }
  | { conflict: true };

const RESERVATION_MS = 30_000;
const digest = (message: string) => createHash("sha256").update(message).digest("hex");

type Receipt = { status: SteerDeliveryStatus; error_code?: string; attemptId?: string };

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class SteerRequestLedger {
  private file(cwd: string, sessionId: string, clientMessageId: string): string {
    const key = createHash("sha256")
      .update(JSON.stringify([sessionId, clientMessageId]))
      .digest("hex");
    return workspaceFile(cwd, `steer-requests/${key}.json`);
  }

  private async read(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
  ): Promise<SteerRecord | undefined> {
    const current = await readOptional(this.file(cwd, sessionId, clientMessageId));
    if (current !== null) return JSON.parse(current) as SteerRecord;
    // Receipts written by earlier releases remain authoritative.
    const legacy = await readOptional(workspaceFile(cwd, "steer-requests.jsonl"));
    return (legacy ?? "")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .reverse()
      .map((line) => JSON.parse(line) as SteerRecord)
      .find((row) => row.session_id === sessionId && row.client_message_id === clientMessageId);
  }

  async status(cwd: string, sessionId: string, clientMessageId: string): Promise<Receipt | null> {
    const record = await this.read(cwd, sessionId, clientMessageId);
    if (!record) return null;
    return {
      status:
        record.status === "reserved"
          ? "pending"
          : record.status === "dispatching"
            ? "indeterminate"
            : record.status,
      error_code: record.error_code,
      attemptId: record.attempt_id,
    };
  }

  async lookup(cwd: string, sessionId: string, clientMessageId: string, message: string) {
    const record = await this.read(cwd, sessionId, clientMessageId);
    if (!record) return null;
    if (record.content_sha256 !== digest(message)) return { conflict: true } as const;
    if (record.status === "reserved") {
      return (record.reserved_until ?? 0) > Date.now() ? ({ status: "pending" } as const) : null;
    }
    return {
      status: record.status === "dispatching" ? ("indeterminate" as const) : record.status,
      attemptId: record.attempt_id,
      error_code: record.error_code,
    };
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
    const file = this.file(cwd, sessionId, clientMessageId);
    const hash = digest(message);
    return withFileWriteLock(file, async () => {
      const prior = await this.read(cwd, sessionId, clientMessageId);
      if (prior && prior.content_sha256 !== hash) return { conflict: true };
      if (
        prior &&
        !(retryRejected && prior.status === "rejected") &&
        !(prior.status === "reserved" && (prior.reserved_until ?? 0) <= Date.now())
      ) {
        return {
          dispatch: false,
          status:
            prior.status === "reserved"
              ? "pending"
              : prior.status === "dispatching"
                ? "indeterminate"
                : prior.status,
          error_code: prior.error_code,
        };
      }
      const attemptId = randomUUID();
      await writeJsonAtomic(file, {
        session_id: sessionId,
        client_message_id: clientMessageId,
        content_sha256: hash,
        status: "reserved",
        attempt_id: attemptId,
        reserved_until: Date.now() + RESERVATION_MS,
      } satisfies SteerRecord);
      return { dispatch: true, attemptId };
    });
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
    const file = this.file(cwd, sessionId, clientMessageId);
    return withFileWriteLock(file, async () => {
      if (signal?.aborted) return false;
      const prior = await this.read(cwd, sessionId, clientMessageId);
      if (!prior || prior.attempt_id !== attemptId || !from.includes(prior.status)) return false;
      if (status === "dispatching" && (prior.reserved_until ?? 0) <= Date.now()) return false;
      await writeJsonAtomic(file, {
        ...prior,
        status,
        reserved_until: undefined,
        error_code: errorCode,
      });
      return true;
    });
  }
}
