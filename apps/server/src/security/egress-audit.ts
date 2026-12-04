import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { applicationState } from "../storage/application-state-scope.js";
import { SettingsStore } from "../storage/settings-store.js";

export const egressAuditRecordSchema = z
  .object({
    connector_type: z.enum(["mcp", "literature", "connector"]),
    connector_id: z.string().min(1).max(256),
    project_id: z.string().max(256).nullable().optional(),
    target_domain: z
      .string()
      .regex(/^[a-z0-9.:[\]-]+$/)
      .max(253),
    approved: z.boolean(),
    note: z
      .string()
      .regex(/^[a-z0-9_-]+$/)
      .max(64)
      .optional(),
    ts: z.number().nonnegative(),
  })
  .strict();

type EgressAuditRecord = z.infer<typeof egressAuditRecordSchema>;
type EgressAuditEntry = Omit<EgressAuditRecord, "ts"> & { ts?: number };
type AuditSink = (entry: EgressAuditRecord) => Promise<void>;

export const builtinEgressLogger = "pi-science-egress";
const auditSinks = new AsyncLocalStorage<AuditSink>();
let builtinSink: AuditSink | undefined;

export function setBuiltinEgressSink(sink: AuditSink): void {
  builtinSink = sink;
}

export function withEgressAuditSink<T>(sink: AuditSink, operation: () => T): T {
  return auditSinks.run(sink, operation);
}

export async function egressAuditEnabled(): Promise<boolean> {
  if (builtinSink || auditSinks.getStore()) return true;
  try {
    return (await new SettingsStore().read()).egress_audit !== false;
  } catch {
    console.warn("[pi-science] egress audit settings read failed");
    return false;
  }
}

function normalizeTargetDomain(raw: string): string {
  try {
    const target = new URL(raw);
    return /^https?:$/.test(target.protocol)
      ? target.hostname.toLowerCase() || "unknown"
      : "unknown";
  } catch {
    return "unknown";
  }
}

export async function recordEgress(entry: EgressAuditEntry): Promise<void> {
  await recordSanitizedEgress({
    ...entry,
    target_domain: normalizeTargetDomain(entry.target_domain),
    note: entry.note && /^[a-z0-9_-]{1,64}$/.test(entry.note) ? entry.note : undefined,
    ts: entry.ts ?? Date.now() / 1000,
  });
}

/** Accepts a metadata-only event from a first-party connector or Worker. */
export async function recordSanitizedEgress(input: unknown): Promise<void> {
  try {
    const store = applicationState();
    const sink = auditSinks.getStore() ?? builtinSink;
    if ((!store && !sink) || !(await egressAuditEnabled())) return;
    const entry = egressAuditRecordSchema.parse(input);
    if (!store) {
      await sink?.(entry);
      return;
    }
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
