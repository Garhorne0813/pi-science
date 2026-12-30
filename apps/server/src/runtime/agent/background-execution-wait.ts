import type { ExecutionRecord } from "@pi-science/contracts";
import { subscribeExecutionEvents } from "../executions/execution-events.js";
import { ExecutionBudgetLedger } from "../executions/execution-budget.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";

function isActive(record: ExecutionRecord) {
  return record.status === "pending" || record.status === "running";
}

export async function waitForRunExecutions(
  executions: ExecutionRepository,
  cwd: string,
  sessionId: string,
  operationId: string,
  seen: string[],
  signal: AbortSignal,
): Promise<ExecutionRecord[]> {
  const delivered = new Set(seen);
  const read = async () => {
    signal.throwIfAborted();
    const records = await executions.list(cwd, {
      session_id: sessionId,
      operation_id: operationId,
      background: true,
      limit: 100,
    });
    return records.filter((record) => !delivered.has(record.execution_id));
  };
  // Subscribe before reading the durable snapshot so a completion racing the
  // initial query is observed, even if no waiter has parked yet.
  let changed = false;
  let wake: (() => void) | undefined;
  const unsubscribe = subscribeExecutionEvents(cwd, () => {
    changed = true;
    wake?.();
  });
  try {
    let deadline: number | undefined;
    while (true) {
      changed = false;
      const records = await read();
      const terminal = records.filter((record) => !isActive(record));
      if (terminal.length || records.length === 0) return terminal.slice(0, 8);
      if (deadline === undefined) {
        const budget = await new ExecutionBudgetLedger(cwd, operationId, true).status();
        if (budget.cancelled) return [];
        deadline = Math.min(Date.now() + 300_000, budget.deadline);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return records;
      if (changed) continue;
      await new Promise<void>((resolve) => {
        // A bounded backstop also picks up database updates by another process.
        const timer = setTimeout(() => wake?.(), Math.min(remaining, 2_000));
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
