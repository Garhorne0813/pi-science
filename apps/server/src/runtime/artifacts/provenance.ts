import { createHash } from "node:crypto";
import { provenanceRecordSchema, type ProvenanceRecord } from "@pi-science/contracts";
import {
  appendJsonLineUnlocked,
  readJsonLines,
  withFileWriteLock,
  workspaceFile,
} from "../../storage/persistence.js";

export async function recordProvenance(
  cwd: string,
  body: Record<string, unknown>,
): Promise<ProvenanceRecord> {
  const path = String(body.path ?? "");
  return withFileWriteLock(workspaceFile(cwd, "provenance.jsonl"), async () => {
    const records = await readJsonLines<ProvenanceRecord>(workspaceFile(cwd, "provenance.jsonl"));
    const version =
      records
        .filter((record) => record.path === path)
        .reduce((max, record) => Math.max(max, record.version), 0) + 1;
    const content = typeof body.content === "string" ? body.content : undefined;
    const record = provenanceRecordSchema.parse({
      path,
      version,
      ts: Date.now() / 1000,
      tool: String(body.tool ?? "unknown"),
      sessionId: String(body.session_id ?? body.sessionId ?? ""),
      ...(body.tool_call_id ? { toolCallId: String(body.tool_call_id) } : {}),
      ...(body.model ? { model: String(body.model) } : {}),
      ...(content !== undefined
        ? {
            contentHash: createHash("sha256").update(content).digest("hex").slice(0, 16),
            content: content.slice(0, 100_000),
          }
        : {}),
      ...(body.diff ? { diff: String(body.diff) } : {}),
      ...(body.execution_id ? { executionId: String(body.execution_id) } : {}),
    });
    await appendJsonLineUnlocked(workspaceFile(cwd, "provenance.jsonl"), record);
    return record;
  });
}
