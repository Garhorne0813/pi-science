import { ApplicationError, isApplicationErrorKind } from "../../modules/application-error.js";
/** Rejected by the Store before the request was posted to the worker. */
export class SqliteAdmissionError extends ApplicationError {
  constructor(code: "SQLITE_OVERLOADED" | "SQLITE_REQUEST_TOO_LARGE") {
    super(
      code === "SQLITE_OVERLOADED" ? "unavailable" : "invalid_input",
      code,
      code === "SQLITE_OVERLOADED"
        ? "SQLite request queue is full; retry later"
        : "SQLite request exceeds the size limit",
    );
  }
}

export type SqliteErrorCode =
  | "SQLITE_BUSY"
  | "SQLITE_CORRUPT"
  | "SQLITE_FULL"
  | "SQLITE_IOERR"
  | "SQLITE_TIMEOUT"
  | "SQLITE_WORKER"
  | "SQLITE_NOT_READY"
  | "SQLITE_CLOSED"
  | "SQLITE_MIGRATION"
  | "SQLITE_UNKNOWN";

export class SqliteStateError extends Error {
  readonly code: SqliteErrorCode;
  readonly cause?: unknown;

  constructor(message: string, code: SqliteErrorCode = "SQLITE_UNKNOWN", cause?: unknown) {
    super(message, { cause });
    this.name = "SqliteStateError";
    this.code = code;
    this.cause = cause;
  }
}

export function classifySqliteError(error: unknown): SqliteErrorCode {
  const value = error as { code?: unknown; message?: unknown; errcode?: unknown };
  const code = typeof value?.code === "string" ? value.code.toUpperCase() : "";
  if (code === "ERR_SQLITE_ERROR" && typeof value.errcode === "number") {
    // Node exposes extended SQLite result codes here. Their low byte is the primary code.
    switch (value.errcode & 0xff) {
      case 5: // SQLITE_BUSY
      case 6: // SQLITE_LOCKED
        return "SQLITE_BUSY";
      case 10:
        return "SQLITE_IOERR";
      case 11: // SQLITE_CORRUPT
      case 26: // SQLITE_NOTADB
        return "SQLITE_CORRUPT";
      case 13:
        return "SQLITE_FULL";
    }
  }
  const message =
    typeof value?.message === "string" ? value.message.toUpperCase() : String(error).toUpperCase();
  if (
    code.includes("BUSY") ||
    message.includes("SQLITE_BUSY") ||
    message.includes("DATABASE IS LOCKED")
  )
    return "SQLITE_BUSY";
  if (
    code.includes("CORRUPT") ||
    message.includes("SQLITE_CORRUPT") ||
    message.includes("MALFORMED")
  )
    return "SQLITE_CORRUPT";
  if (
    code.includes("FULL") ||
    message.includes("SQLITE_FULL") ||
    message.includes("DISK FULL") ||
    message.includes("DATABASE OR DISK IS FULL")
  )
    return "SQLITE_FULL";
  if (code.includes("IOERR") || message.includes("DISK I/O ERROR")) return "SQLITE_IOERR";
  return "SQLITE_UNKNOWN";
}

export function errorFromWorker(value: {
  name?: string;
  message?: string;
  code?: string;
  stack?: string;
  kind?: string;
  details?: unknown;
}): SqliteStateError | ApplicationError {
  const error = isApplicationErrorKind(value.kind)
    ? new ApplicationError(
        value.kind,
        value.code ?? "application_error",
        value.message ?? "Application request failed",
        value.details,
      )
    : new SqliteStateError(
        value.message ?? "SQLite worker request failed",
        isSqliteErrorCode(value.code) ? value.code : "SQLITE_WORKER",
      );
  error.name = value.name ?? "SqliteWorkerError";
  if (value.stack) error.stack = value.stack;
  return error;
}

function isSqliteErrorCode(value: string | undefined): value is SqliteErrorCode {
  return (
    value === "SQLITE_BUSY" ||
    value === "SQLITE_CORRUPT" ||
    value === "SQLITE_FULL" ||
    value === "SQLITE_IOERR" ||
    value === "SQLITE_TIMEOUT" ||
    value === "SQLITE_WORKER" ||
    value === "SQLITE_NOT_READY" ||
    value === "SQLITE_CLOSED" ||
    value === "SQLITE_MIGRATION" ||
    value === "SQLITE_UNKNOWN"
  );
}
