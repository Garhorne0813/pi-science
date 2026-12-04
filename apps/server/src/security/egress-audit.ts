import { applicationState } from "../storage/application-state-scope.js";
import { SettingsStore } from "../storage/settings-store.js";

import {
  egressAuditRecordSchema,
  sanitizeEgress,
  type EgressAuditEntry,
} from "./egress-audit-transport.js";

export async function egressAuditEnabled(): Promise<boolean> {
  try {
    return (await new SettingsStore().read()).egress_audit !== false;
  } catch {
    console.warn("[pi-science] egress audit settings read failed");
    return false;
  }
}

export async function recordEgress(entry: EgressAuditEntry): Promise<void> {
  await recordSanitizedEgress(sanitizeEgress(entry));
}

/** Accepts a metadata-only event from a first-party connector or Worker. */
export async function recordSanitizedEgress(input: unknown): Promise<void> {
  try {
    const store = applicationState();
    if (!store || !(await egressAuditEnabled())) return;
    const entry = egressAuditRecordSchema.parse(input);
    await store.batch([
      {
        sql: `INSERT INTO egress_audit
                (occurred_at, connector_type, connector_id, project_id, target_domain, approved, note)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [
          entry.ts,
          entry.connector_type,
          entry.connector_id,
          entry.project_id ?? null,
          entry.target_domain,
          Number(entry.approved),
          entry.note ?? null,
        ],
      },
      {
        sql: `DELETE FROM egress_audit WHERE id IN (
                SELECT id FROM egress_audit WHERE occurred_at < ? ORDER BY occurred_at, id LIMIT 128
              )`,
        params: [Date.now() / 1000 - 30 * 86400],
      },
    ]);
  } catch {
    console.warn("[pi-science] egress audit write failed");
  }
}
