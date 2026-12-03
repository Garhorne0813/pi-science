import { z } from "zod";
export const sourceSchema = z
  .object({
    kind: z.enum(["message", "session", "run", "artifact", "file", "citation", "memory"]),
    locator: z.string().min(1).max(500),
    projectId: z.string().max(200).optional(),
    digest: z.string().max(128).optional(),
    version: z.string().max(100).optional(),
  })
  .strict();
export const contentSchema = z
  .object({
    scope: z.enum(["profile", "project"]),
    kind: z.enum([
      "preference",
      "workflow",
      "environment",
      "reference",
      "observation",
      "finding",
      "decision",
    ]),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(4000),
    pinned: z.boolean().default(false),
    evidenceLevel: z.enum(["user_stated", "observed", "inferred"]).default("inferred"),
    sources: z.array(sourceSchema).max(20).default([]),
  })
  .strict();
export type MemoryContent = z.infer<typeof contentSchema>;
export type MemoryContext = {
  ownerId: string;
  projectId: string;
  sessionId?: string;
  actor: "user" | "agent" | "science_review" | "dream";
  agentKey?: string;
};
export type MemoryRecord = MemoryContent & {
  id: string;
  ownerId: string;
  projectId?: string;
  agentKey?: string;
  origin: "user_manual" | "agent_tool" | "historical" | "science_review" | "dream";
  status: "active" | "pending_review" | "needs_review" | "rejected" | "superseded" | "archived";
  revision: number;
  contentHash: string;
  reviewRequired: boolean;
  reviewStatus: "not_required" | "pending" | "approved" | "rejected" | "stale";
  approvedContentHash?: string;
  createdAt: number;
  updatedAt: number;
};
export const settingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    proactive: z.boolean().default(true),
  })
  .strict();

export const memoryReference = (record: MemoryRecord) => ({
  id: record.id,
  body: record.body,
  scope: record.scope,
  evidenceLevel: record.evidenceLevel,
  reviewStatus: record.reviewStatus,
});
export type MemoryReference = ReturnType<typeof memoryReference>;

export type MemorySettings = z.infer<typeof settingsSchema> & {
  revision: number;
  reauthorizationRequired?: true;
};

/** Human record browsing; automatic recall keeps its separate bounded policy. */
export const memoryBrowseQuerySchema = z.object({
  q: z.string().max(500).default(""),
  scope: contentSchema.shape.scope.optional(),
  kind: contentSchema.shape.kind.optional(),
  status: z
    .enum([
      "active",
      "pending_review",
      "needs_review",
      "rejected",
      "superseded",
      "archived",
      "approved",
    ])
    .optional(),
  pending: z.union([z.boolean(), z.stringbool()]).optional(),
  sort: z.enum(["updated_desc", "created_desc", "relevance"]).optional(),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type MemoryBrowseResult = {
  records: MemoryRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  sort: "updated_desc" | "created_desc" | "relevance";
};
