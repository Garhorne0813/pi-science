import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CoreCommand } from "../../../storage/sqlite/core-session-command.js";
import {
  CoreStorageOutcomeUnknownError,
  type RequestCoreSession,
} from "../sqlite-core-session-repo.js";

const id = z.string().min(1).max(128);
const seq = z.number().int().nonnegative();
const entryType = z.enum(["message", "compaction", "branch_summary", "custom"]);
const cursor = z.object({ seq }).strict();
const address = z
  .object({
    namespace: z.string().max(2048),
    key: z.string().max(2048),
    kind: z.enum(["value", "list"]).optional(),
  })
  .strict();
const scan = z.object({
  fromSeq: seq.optional(),
  toSeq: seq.optional(),
  order: z.enum(["asc", "desc"]).optional(),
  limit: seq.optional(),
});
const branch = z
  .object({
    start: id,
    type: entryType.optional(),
    customType: z.string().optional(),
    stopAtType: entryType.optional(),
    stopAtId: id.optional(),
    order: z.enum(["newestFirst", "oldestFirst"]).optional(),
    limit: seq.optional(),
    cursor: cursor.optional(),
  })
  .strict();

const entryBase = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("message"),
        id,
        parentId: id.nullable(),
        message: z.object({ role: z.string() }).passthrough(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("custom"),
        id,
        parentId: id.nullable(),
        customType: z.string(),
        data: z.json().optional(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("compaction"),
        id,
        parentId: id.nullable(),
        summary: z.string(),
        retainedTail: z.array(z.json()),
        tokensBefore: z.number(),
        fromHook: z.boolean(),
      })
      .passthrough(),
    z
      .object({
        type: z.literal("branch_summary"),
        id,
        parentId: id.nullable(),
        fromId: id.nullable(),
        summary: z.string(),
        fromHook: z.boolean(),
      })
      .passthrough(),
  ])
  .refine((entry) => !Object.hasOwn(entry, "kind"), "Entry must not override its write kind");
const usageBase = z
  .object({
    id,
    entryId: id.optional(),
    adjustment: z.boolean(),
    usage: z
      .object({
        input: z.number(),
        output: z.number(),
        totalTokens: z.number(),
        cacheRead: z.number(),
        cacheWrite: z.number(),
        cacheWrite1h: z.number().optional(),
        reasoning: z.number().optional(),
        cost: z
          .object({
            input: z.number(),
            output: z.number(),
            cacheRead: z.number(),
            cacheWrite: z.number(),
            total: z.number(),
          })
          .strict(),
      })
      .strict(),
  })
  .passthrough()
  .refine((usage) => !Object.hasOwn(usage, "kind"), "Usage must not override its write kind");
const writeAddress = { namespace: address.shape.namespace, key: address.shape.key };
const write = z.union([
  z.object({ kind: z.literal("entry"), entry: entryBase }).strict(),
  z.object({ kind: z.literal("usage"), row: usageBase }).strict(),
  z
    .object({ kind: z.literal("value"), op: z.literal("set"), ...writeAddress, value: z.json() })
    .strict(),
  z.object({ kind: z.literal("value"), op: z.literal("delete"), ...writeAddress }).strict(),
  z
    .object({ kind: z.literal("list"), op: z.literal("append"), ...writeAddress, value: z.json() })
    .strict(),
  z.object({ kind: z.literal("list"), op: z.literal("delete"), ...writeAddress }).strict(),
]);
const fork = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("tree"), id: z.string().uuid() }).strict(),
  z
    .object({
      scope: z.literal("branch"),
      id: z.string().uuid(),
      branch: id,
      entryId: id.optional(),
      position: z.enum(["before", "at"]).optional(),
    })
    .strict(),
]);
const scoped = { sessionId: id };
const command = z.discriminatedUnion("action", [
  z
    .object({ action: z.enum(["metadata", "metadataAfterWrites", "stats", "delete"]), ...scoped })
    .strict(),
  z
    .object({
      action: z.literal("create"),
      ...scoped,
      ownership: z
        .object({
          purpose: z.enum(["conversation", "subagent", "research", "review"]),
          parentSessionId: id.optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ action: z.enum(["entries", "deliveries"]), ...scoped, ids: z.array(id) }).strict(),
  z.object({ action: z.enum(["value", "values"]), ...scoped, address }).strict(),
  z
    .object({
      action: z.literal("listElements"),
      ...scoped,
      address,
      options: z
        .object({
          limit: seq.optional(),
          cursor: cursor.optional(),
          order: z.enum(["asc", "desc"]).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ action: z.enum(["branch", "branchStructure"]), ...scoped, query: branch }).strict(),
  z.object({ action: z.literal("usage"), ...scoped, query: scan.strict() }).strict(),
  z
    .object({
      action: z.literal("scanEntries"),
      ...scoped,
      query: scan
        .extend({
          type: entryType.optional(),
          customType: z.string().optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("commit"),
      ...scoped,
      requestId: z.string().uuid(),
      writes: z.array(write),
    })
    .strict(),
  z.object({ action: z.literal("fork"), ...scoped, options: fork }).strict(),
]);

export const coreStorageRequestSchema = z
  .object({
    type: z.literal("core_storage_request"),
    id: z.string().uuid(),
    command: z.unknown(),
  })
  .strict();
export const coreStorageResponseSchema = z
  .object({
    type: z.literal("core_storage_result"),
    id: z.string().uuid(),
    result: z.union([
      z.object({ value: z.unknown() }).strict(),
      z.object({ error: z.string(), outcomeUnknown: z.literal(true).optional() }).strict(),
    ]),
  })
  .strict();
export type CoreStorageRequest = z.infer<typeof coreStorageRequestSchema>;
export type CoreStorageResponse = z.infer<typeof coreStorageResponseSchema>;

export const MAX_CORE_IPC_PENDING = 16;
const MAX_CORE_IPC_BYTES = 4 * 1024 * 1024;

export function parseCoreStorageCommand(input: unknown): Exclude<CoreCommand, { action: "list" }> {
  // Size is checked before traversing payloads with the validation schema.
  if (Buffer.byteLength(JSON.stringify(input) ?? "") > MAX_CORE_IPC_BYTES)
    throw new Error("Core storage request is too large");
  return command.parse(input) as Exclude<CoreCommand, { action: "list" }>;
}

/** The Worker sends Core operations only. The Server binds the workspace and session. */
export class CoreStorageBridge {
  private readonly pending = new Map<string, (response: CoreStorageResponse["result"]) => void>();
  private disconnected = false;

  constructor(
    private readonly send: (request: CoreStorageRequest) => void,
    private readonly timeoutMs = 25_000,
  ) {}

  readonly request: RequestCoreSession = async <T>(command: CoreCommand) => {
    if (this.disconnected) throw new Error("Core storage IPC disconnected");
    if (this.pending.size >= MAX_CORE_IPC_PENDING) throw new Error("Core storage IPC overloaded");
    if (Buffer.byteLength(JSON.stringify(command)) > MAX_CORE_IPC_BYTES)
      throw new Error("Core storage request is too large");
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const finish = (result: CoreStorageResponse["result"]) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if ("error" in result)
          reject(
            result.outcomeUnknown
              ? new CoreStorageOutcomeUnknownError(result.error)
              : new Error(result.error),
          );
        else resolve(result.value as T);
      };
      const timeout = setTimeout(
        () =>
          finish({ error: "Core storage IPC timed out; outcome unknown", outcomeUnknown: true }),
        this.timeoutMs,
      );
      this.pending.set(id, finish);
      try {
        this.send({ type: "core_storage_request", id, command });
      } catch {
        finish({ error: "Core storage IPC send failed; outcome unknown", outcomeUnknown: true });
      }
    });
  };

  receive(response: CoreStorageResponse): void {
    this.pending.get(response.id)?.(response.result);
  }

  disconnect(): void {
    this.disconnected = true;
    for (const finish of this.pending.values())
      finish({ error: "Core storage IPC disconnected; outcome unknown", outcomeUnknown: true });
  }
}
