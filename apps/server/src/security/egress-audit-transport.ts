import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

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
export type EgressAuditEntry = Omit<EgressAuditRecord, "ts"> & { ts?: number };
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

export function sanitizeEgress(entry: EgressAuditEntry): EgressAuditRecord {
  return {
    ...entry,
    target_domain: normalizeTargetDomain(entry.target_domain),
    note: entry.note && /^[a-z0-9_-]{1,64}$/.test(entry.note) ? entry.note : undefined,
    ts: entry.ts ?? Date.now() / 1000,
  };
}

export async function egressAuditEnabled(): Promise<boolean> {
  return Boolean(auditSinks.getStore() ?? builtinSink);
}

export async function recordEgress(entry: EgressAuditEntry): Promise<void> {
  await emitSanitizedEgress(sanitizeEgress(entry));
}

export async function emitSanitizedEgress(input: unknown): Promise<void> {
  const sink = auditSinks.getStore() ?? builtinSink;
  if (!sink) return;
  try {
    await sink(egressAuditRecordSchema.parse(input));
  } catch {
    console.warn("[pi-science] egress audit transport failed");
  }
}
