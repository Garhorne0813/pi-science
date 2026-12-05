import { configPath, withFileWriteLock } from "../persistence.js";
import { SqliteStateStore } from "./state-store.js";

/** Standalone callers have no app lifecycle. Use the launcher's instance.lock
 * for short-lived Store access. Server callers supply the app-owned Store. */
export async function withStateStore<T>(
  store: SqliteStateStore | undefined,
  operation: (store: SqliteStateStore) => Promise<T>,
): Promise<T> {
  if (store) return operation(store);
  const path = configPath("state.sqlite");
  return withFileWriteLock(configPath("instance"), async () => {
    const standalone = new SqliteStateStore({ path });
    try {
      await standalone.start();
      return await operation(standalone);
    } finally {
      await standalone.close();
    }
  });
}
