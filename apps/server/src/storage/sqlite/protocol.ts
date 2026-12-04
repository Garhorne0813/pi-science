import type { EventCommand } from "./event-journal-command.js";
import type { CoreCommand } from "./core-session-command.js";
import type { QueueCommand } from "../../modules/session/session-queue-command.js";
import type { ApplicationErrorKind } from "../../modules/application-error.js";
import type { MemoryCommand } from "../../modules/memory/commands.js";
export type SqlValue = null | number | bigint | string | Uint8Array;

export interface SqlStatement {
  sql: string;
  params?: SqlValue[];
  expectedChanges?: number;
}

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface Migration {
  version: number;
  name: string;
  sql: string;
  checksum: string;
  /** Checksums of previously shipped, schema-compatible migration revisions. */
}

export type SqliteRequest = { measureTiming?: true } & (
  | { id: number; type: "events"; workspace: string; sessionId: string; command: EventCommand }
  | { id: number; type: "core"; workspace: string; command: CoreCommand }
  | { id: number; type: "queue"; command: QueueCommand }
  | { id: number; type: "memory"; command: MemoryCommand }
  | { id: number; type: "get"; sql: string; params: SqlValue[] }
  | { id: number; type: "all"; sql: string; params: SqlValue[] }
  | { id: number; type: "run"; sql: string; params: SqlValue[] }
  | { id: number; type: "batch"; statements: SqlStatement[] }
  | { id: number; type: "migrate"; migrations: Migration[] }
  | { id: number; type: "backup"; path: string }
  | { id: number; type: "checkpoint" }
  | { id: number; type: "close" }
);

export type SqliteRequestInput =
  | Omit<Extract<SqliteRequest, { type: "events" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "core" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "queue" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "memory" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "get" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "all" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "run" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "batch" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "migrate" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "backup" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "checkpoint" }>, "id">
  | Omit<Extract<SqliteRequest, { type: "close" }>, "id">;

export interface SqliteReadyMessage {
  type: "ready";
  journalMode: string;
}

export interface SqliteResponse {
  type: "response";
  id: number;
  ok: true;
  value: unknown;
  timing?: { startedAt: number; processingMs: number };
}

export interface SqliteErrorResponse {
  type: "response";
  id: number;
  ok: false;
  error: {
    name: string;
    message: string;
    code?: string;
    kind?: ApplicationErrorKind;
    details?: unknown;
    stack?: string;
  };
}

export type SqliteWorkerMessage = SqliteReadyMessage | SqliteResponse | SqliteErrorResponse;
