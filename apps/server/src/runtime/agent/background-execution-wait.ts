import { subscribeExecutionEvents } from "../executions/execution-events.js";

export async function waitForExecution<T extends { status: string }>(
  cwd: string,
  executionId: string,
  read: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let changed = false;
  let wake: (() => void) | undefined;
  // Subscribe before reading so completion racing the first query isn't lost.
  const unsubscribe = subscribeExecutionEvents(cwd, (event) => {
    if (event.execution_id !== executionId) return;
    changed = true;
    wake?.();
  });
  try {
    while (true) {
      signal.throwIfAborted();
      changed = false;
      const result = await read();
      if (result.status !== "pending" && result.status !== "running") return result;
      if (changed) continue;
      await new Promise<void>((resolve) => {
        // The backstop also observes durable updates made by another process.
        const timer = setTimeout(() => wake?.(), 2_000);
        wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          wake = undefined;
          resolve();
        };
        const onAbort = () => wake?.();
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
    }
  } finally {
    unsubscribe();
  }
}
