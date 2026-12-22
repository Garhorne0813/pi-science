import { ApplicationError } from "../application-error.js";
import { z } from "zod";
import {
  contentSchema,
  settingsSchema,
  memoryBrowseQuerySchema,
  type MemoryRecord,
  type MemorySettings,
  type MemoryBrowseResult,
} from "@pi-science/contracts";

const empty = z.object({}).passthrough();
const id = z.object({ id: z.string() }).passthrough();
const cas = id.extend({ expectedRevision: z.number(), contentHash: z.string() });
export const MEMORY_APPEND_CANDIDATE_LIMIT = 3;
const candidateVersion = z.object({
  id: z.string().min(1).max(200),
  revision: z.number().int().positive(),
  contentHash: z.string().min(1).max(128),
});
const lease = id.extend({ leaseToken: z.string() });
const usage = lease.extend({
  tokens: z.number(),
  costUsd: z.number(),
  model: z.string().optional(),
});
const kind = z.enum(["dream", "science_review"]);
const search = memoryBrowseQuerySchema.partial().passthrough();
const review = z
  .object({
    id: z.string().optional(),
    proposalId: z.string().optional(),
    expectedRevision: z.number().optional(),
    contentHash: z.string().optional(),
  })
  .passthrough();

/** IPC schemas belong to the Memory domain; the SQLite transport only carries them. */
export const memoryCommandSchemas = {
  settings: empty,
  "settings.update": z.object({
    expectedRevision: z.number(),
    settings: settingsSchema.extend({ enabled: z.boolean() }),
  }),
  browse: search,
  list: search,
  "agent.search": search,
  recall: search,
  read: id,
  write: z
    .object({
      id: z.string().optional(),
      content: contentSchema.extend({ pinned: z.boolean().optional() }).optional(),
      operation: z.enum(["append", "replace", "archive"]).optional(),
      expectedRevision: z.number().optional(),
      contentHash: z.string().optional(),
      reason: z.string().optional(),
      operationKey: z.string().optional(),
      acknowledgedCandidates: z
        .array(candidateVersion)
        .min(1)
        .max(MEMORY_APPEND_CANDIDATE_LIMIT)
        .optional(),
    })
    .passthrough(),
  approve: review,
  "proposal.update": review.extend({ proposalId: z.string(), content: contentSchema }),
  reject: review,
  reviews: empty,
  history: id,
  delete: cas,
  "mark.stale": cas,
  restore: cas,
  "archive.batch": z.object({ records: z.array(cas).min(1).max(100) }),
  pin: cas.extend({ pinned: z.boolean() }),
  "run.skip": z.object({
    kind,
    reason: z.string(),
  }),
  "run.pending": empty,
  runs: empty,
  "run.reconcile": empty,
  "run.enqueue": z.object({ kind, logicalKey: z.string(), deadline: z.number() }).passthrough(),
  "run.claim": id,
  "run.cancel": id,
  "run.apply": id.extend({ verifiedProposals: z.array(cas).max(5) }),
  "run.get": id,
  "run.scienceReview": z.object({ messageId: z.string().min(1) }),
  "run.retry": id.extend({ deadline: z.number() }),
  "run.dispatch": lease,
  "run.heartbeat": lease,
  "run.usage": usage,
  "run.finish": usage.extend({ outputs: z.array(z.unknown()) }),
  "run.fail": lease.extend({
    error: z.string(),
    tokens: z.number().optional(),
    costUsd: z.number().optional(),
    model: z.string().optional(),
  }),
  export: empty,
} as const;
export type MemoryAction = keyof typeof memoryCommandSchemas;
export type MemoryInput<K extends MemoryAction> = z.input<(typeof memoryCommandSchemas)[K]>;
export interface MemoryProposal {
  id: string;
  recordId: string;
  expectedRevision: number;
  expectedHash: string;
  contentHash: string;
  candidate: MemoryRecord;
  status: string;
  reason: string;
  runId?: string;
  current?: MemoryRecord;
}
export interface MemoryRun {
  id: string;
  kind: "dream" | "science_review";
  status: string;
  createdAt: number;
  deadline: number;
  evidence?: string;
  executionIds?: string[];
  endedAt?: number;
  startedAt?: number;
  leaseUntil?: number;
  leaseToken?: string;
  sessionId?: string;
  resolvedModel?: string;
  retryable?: boolean;
  records?: MemoryRecord[];
  results?: MemoryWriteResult[];
  messages?: Array<{ id: string; role: string; text: string }>;
  error?: string;
  reason?: string;
}
export type ClaimedMemoryRun = MemoryRun & { leaseToken: string; leaseUntil: number };
export interface MemorySkip {
  id: string;
  kind: "dream" | "science_review";
  status: "skipped";
  createdAt: number;
  reason: string;
}
export type MemoryWriteResult =
  | { record: MemoryRecord; proposal?: never }
  | { proposal: MemoryProposal; record?: never };
export type MemoryCandidateVersion = z.infer<typeof candidateVersion>;
export type MemoryAppendConflict = {
  outcome: "possible_conflict";
  candidates: Array<
    MemoryCandidateVersion & Pick<MemoryRecord, "title" | "kind"> & { preview: string }
  >;
  record?: never;
  proposal?: never;
};
interface MemoryOutputs {
  settings: MemorySettings;
  "settings.update": MemorySettings;
  browse: MemoryBrowseResult;
  list: { records: MemoryRecord[] };
  recall: { records: MemoryRecord[] };
  "agent.search": {
    records: Array<
      Omit<MemoryRecord, "body" | "sources"> & { preview: string; sourceCount: number }
    >;
    truncated: boolean;
  };
  read: { record: MemoryRecord };
  write: MemoryWriteResult | MemoryAppendConflict;
  approve: MemoryWriteResult;
  "proposal.update": { proposal: MemoryProposal };
  reject: MemoryWriteResult;
  reviews: { records: MemoryRecord[]; proposals: MemoryProposal[] };
  history: { revisions: unknown[]; reviews: unknown[] };
  restore: { record: MemoryRecord };
  "archive.batch": { records: MemoryRecord[] };
  pin: { record: MemoryRecord };
  "run.skip": MemorySkip;
  "run.pending": { runs: Array<{ id: string; projectId: string; cwd: string }> };
  runs: { runs: Array<MemoryRun | MemorySkip> };
  "run.enqueue": MemoryRun;
  "run.claim": ClaimedMemoryRun | null;
  "run.cancel": MemoryRun;
  "run.apply": { applied: number };
  "run.get": MemoryRun;
  "run.scienceReview": MemoryRun | null;
  "run.retry": MemoryRun;
  "run.finish": MemoryRun;
  "run.fail": MemoryRun;
  export: {
    version: number;
    records: MemoryRecord[];
    history: unknown[];
  };
}
type SuccessActions =
  | "delete"
  | "mark.stale"
  | "run.reconcile"
  | "run.dispatch"
  | "run.heartbeat"
  | "run.usage";
export type MemoryCommands = {
  [K in MemoryAction]: {
    input: MemoryInput<K>;
    output: K extends keyof MemoryOutputs
      ? MemoryOutputs[K]
      : K extends SuccessActions
        ? { ok: true }
        : never;
  };
};
export type MemoryOutput<K extends MemoryAction> = MemoryCommands[K]["output"];
export type MemoryCommand = {
  [K in MemoryAction]: {
    action: K;
    input: MemoryInput<K>;
    context: import("@pi-science/contracts").MemoryContext;
  };
}[MemoryAction];
export function parseMemoryInput<K extends MemoryAction>(
  action: K,
  input: unknown,
): MemoryInput<K> {
  const parsed = memoryCommandSchemas[action].safeParse(input);
  if (!parsed.success)
    throw new ApplicationError(
      "invalid_input",
      "invalid_memory_command",
      "Invalid Memory command input",
      { fields: parsed.error.issues.map((issue) => issue.path.join(".")) },
    );
  return parsed.data as MemoryInput<K>;
}
export function parseMemoryCommand(value: unknown): MemoryCommand {
  const parsed = z
    .object({
      action: z.enum(Object.keys(memoryCommandSchemas) as [MemoryAction, ...MemoryAction[]]),
      context: z.object({
        ownerId: z.string(),
        projectId: z.string(),
        actor: z.enum(["user", "agent", "science_review", "dream"]),
        sessionId: z.string().optional(),
        agentKey: z.string().optional(),
      }),
      input: z.unknown(),
    })
    .safeParse(value);
  if (!parsed.success)
    throw new ApplicationError(
      "invalid_input",
      "invalid_memory_command",
      "Invalid Memory command envelope",
    );
  const envelope = parsed.data;
  return { ...envelope, input: parseMemoryInput(envelope.action, envelope.input) } as MemoryCommand;
}

export function scienceReviewKey(projectId: string, sessionId: string, messageId: string): string {
  return `science-review:${projectId}:${sessionId}:${messageId}`;
}
