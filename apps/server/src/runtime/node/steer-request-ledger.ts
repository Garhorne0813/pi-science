import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withFileWriteLock, workspaceFile, writeJsonAtomic } from "../../storage/persistence.js";
import type { SteerDeliveryStatus } from "@pi-science/contracts";

interface SteerRecord {
  session_id: string;
  client_message_id: string;
  content_sha256: string;
  status: SteerDeliveryStatus;
  error_code?: string;
}

export type ClaimSteerResult =
  | { dispatch: true }
  | { dispatch: false; status: SteerDeliveryStatus; error_code?: string }
  | { conflict: true };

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

  async status(cwd: string, sessionId: string, clientMessageId: string) {
    const record = await this.read(cwd, sessionId, clientMessageId);
    if (!record) return null;
    return { status: record.status, error_code: record.error_code };
  }

  async confirm(cwd: string, sessionId: string, clientMessageId: string): Promise<void> {
    const file = this.file(cwd, sessionId, clientMessageId);
    await withFileWriteLock(file, async () => {
      const prior = await this.read(cwd, sessionId, clientMessageId);
      if (prior?.status === "indeterminate") {
        await writeJsonAtomic(file, { ...prior, status: "accepted", error_code: undefined });
      }
    });
  }

  async claim(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    message: string,
    retryRejected = false,
  ): Promise<ClaimSteerResult> {
    const file = this.file(cwd, sessionId, clientMessageId);
    const hash = createHash("sha256").update(message).digest("hex");
    return withFileWriteLock(file, async () => {
      const prior = await this.read(cwd, sessionId, clientMessageId);
      if (prior?.content_sha256 !== undefined && prior.content_sha256 !== hash)
        return { conflict: true };
      if (prior && !(retryRejected && prior.status === "rejected")) {
        return { dispatch: false, status: prior.status, error_code: prior.error_code };
      }
      // Once reserved, an interrupted delivery stays indeterminate. Steers have
      // no durable transcript entry that could prove whether they were consumed.
      await writeJsonAtomic(file, {
        session_id: sessionId,
        client_message_id: clientMessageId,
        content_sha256: hash,
        status: "indeterminate",
      } satisfies SteerRecord);
      return { dispatch: true };
    });
  }

  async settle(
    cwd: string,
    sessionId: string,
    clientMessageId: string,
    message: string,
    status: SteerDeliveryStatus,
    errorCode?: string,
  ): Promise<void> {
    const file = this.file(cwd, sessionId, clientMessageId);
    await withFileWriteLock(file, async () => {
      const prior = await this.read(cwd, sessionId, clientMessageId);
      const hash = createHash("sha256").update(message).digest("hex");
      if (prior?.status !== "indeterminate" || prior.content_sha256 !== hash) return;
      await writeJsonAtomic(file, { ...prior, status, error_code: errorCode });
    });
  }
}
