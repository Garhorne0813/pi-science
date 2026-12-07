import { AsyncLocalStorage } from "node:async_hooks";
import type { SqliteStateStore } from "./sqlite/state-store.js";

const scope = new AsyncLocalStorage<SqliteStateStore>();

/** Bind service helpers to the current app without sharing stores across apps. */
export function withApplicationState<T>(
  store: SqliteStateStore | undefined,
  operation: () => T,
): T {
  return store ? scope.run(store, operation) : operation();
}

export function applicationState(): SqliteStateStore | undefined {
  return scope.getStore();
}
