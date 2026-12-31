import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { executionRecordSchema, type ExecutionRecord } from "@pi-science/contracts";
import type { ConversationEventHub } from "../events/conversation-event-hub.js";
import { ExecutionBudgetLedger, watchExecutionDeadline } from "../executions/execution-budget.js";
import {
  executionIdFor,
  type ExecutionRepository,
  type FinishExecutionInput,
} from "../executions/execution-repository.js";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import { authorizeKernelPolicy } from "../sandbox/kernel-authorization.js";
import { isWithin } from "../sandbox/policy.js";
import { notebookApiRequest, runWorkspaceNotebookCells } from "../notebooks/notebook-operations.js";
import { withWorkspaceAdmission } from "../workspace/workspace-lifecycle.js";
import {
  artifactPublishErrorLimit,
  type BackgroundExecutionOperation,
  type BackgroundExecutionResult,
} from "./worker/background-bash-contract.js";
import { workspaceIdentity } from "./workspace-session-identity.js";

type Submission = Extract<BackgroundExecutionOperation, { action: "notebook_submit" }>;
type ActiveRun = {
  cwd: string;
  sessionId: string;
  controller: AbortController;
  done: Promise<void>;
};
const producer = "background-notebook";

export function isBackgroundNotebook(record: ExecutionRecord): boolean {
  return (
    record.kind === "tool" &&
    record.request.tool === "notebook_run" &&
    record.request.background === true
  );
}

async function waitForNotebook(predecessor: Promise<void>, signal: AbortSignal) {
  if (signal.aborted) return;
  let abort: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    abort = resolve;
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([predecessor, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class BackgroundNotebookRuns {
  private readonly active = new Map<string, ActiveRun>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly owner = ownerProcessIdentity(process.pid, process.platform);
  private stopping = false;

  constructor(
    private readonly executions: ExecutionRepository,
    private readonly events: ConversationEventHub,
    private readonly getBackendUrl: () => string,
    private readonly token: string,
    private readonly shutdownKernelOwner: (cwd: string, sessionId: string) => Promise<void>,
    private readonly hasWorkerOwner: (cwd: string, sessionId: string) => boolean,
  ) {}

  async submit(
    cwd: string,
    sessionId: string,
    operation: Submission,
    signal: AbortSignal,
  ): Promise<ExecutionRecord> {
    return withWorkspaceAdmission(cwd, async () => {
      if (this.stopping) throw new Error("Notebook execution service is stopping");
      signal.throwIfAborted();
      const ledger = new ExecutionBudgetLedger(cwd, operation.operationId, true);
      const budget = await ledger.status();
      if (budget.cancelled || budget.deadline <= Date.now())
        throw new Error("Notebook execution budget expired");
      const policy = await authorizeKernelPolicy(
        cwd,
        undefined,
        operation.grant,
        this.token,
        "notebook_run",
      );
      if (policy.owner !== sessionId)
        throw new Error("Notebook execution authorization does not match the conversation");

      const root = workspaceIdentity(cwd);
      const path = await realpath(resolve(root, operation.params.path));
      if (!isWithin(root, path))
        throw new Error("Background notebook must be inside the workspace");
      const params = { ...operation.params, path: relative(root, path) };
      const id = executionIdFor(
        "background-notebook",
        root,
        sessionId,
        operation.operationId,
        operation.invocationId,
      );
      const digest = createHash("sha256").update(JSON.stringify(params)).digest("hex");
      const admission = randomUUID();
      signal.throwIfAborted();
      const record = await this.executions.start(cwd, {
        execution_id: id,
        kind: "tool",
        surface: "pi",
        producer,
        correlation: {
          session_id: sessionId,
          operation_id: operation.operationId,
          tool_call_id: operation.toolCallId ?? operation.invocationId,
          turn_id: operation.turnId,
        },
        request: {
          tool: "notebook_run",
          background: true,
          ...(operation.waitSeconds ? {} : { completion_notification: "pending" }),
          foreground_wait_until: operation.waitSeconds
            ? Date.now() + operation.waitSeconds * 1000
            : 0,
          path: params.path,
          description: operation.description,
        },
        runtime: { admission, digest, owner_pid: process.pid, owner_identity: this.owner },
      });
      if (record.runtime.digest !== digest)
        throw new Error("Notebook invocation already recorded with different inputs");
      if (record.runtime.admission !== admission) return record;

      const controller = new AbortController();
      // A held workspace admission also covers gaps between cell requests.
      const previous = this.tails.get(path) ?? Promise.resolve();
      const deadline = Math.min(budget.deadline, Date.now() + 600_000);
      const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      const budgetController = new AbortController();
      const stopBudgetWatch = watchExecutionDeadline(
        ledger,
        (error) => budgetController.abort(error),
        () => this.executions.isForegroundWaiting(cwd, id),
      );
      const done = withWorkspaceAdmission(cwd, async () => {
        try {
          const signal = AbortSignal.any([controller.signal, timeout, budgetController.signal]);
          await waitForNotebook(previous, signal);
          await this.run(cwd, sessionId, id, { ...operation, params }, signal);
        } finally {
          await stopBudgetWatch();
          this.active.delete(id);
          await this.retireIdleOwner(root, sessionId);
        }
      });
      const drain = done.catch((error) =>
        console.warn("Could not settle background Notebook execution", id, error),
      );
      const tail = previous.then(() => drain);
      this.tails.set(path, tail);
      void tail.then(() => {
        if (this.tails.get(path) === tail) this.tails.delete(path);
      });
      this.active.set(id, { cwd: root, sessionId, controller, done });
      return record;
    });
  }

  hasOwner(cwd: string, sessionId: string): boolean {
    const root = workspaceIdentity(cwd);
    return [...this.active.values()].some((run) => run.cwd === root && run.sessionId === sessionId);
  }

  async retireIdleOwner(cwd: string, sessionId: string): Promise<void> {
    const root = workspaceIdentity(cwd);
    if (!this.hasOwner(root, sessionId) && !this.hasWorkerOwner(root, sessionId))
      await this.shutdownKernelOwner(root, sessionId);
  }

  async cancel(cwd: string, id: string): Promise<ExecutionRecord | null> {
    const record = await this.executions.get(cwd, id);
    if (!record || !isBackgroundNotebook(record)) return null;
    const run = this.active.get(id);
    run?.controller.abort(new Error("Notebook execution cancelled"));
    if (record.status !== "running") return record;
    // Cancellation also fences a queued run before it can start another cell.
    return this.executions.finish(cwd, id, { producer, status: "cancelled" });
  }

  async cancelOwner(cwd: string, sessionId: string): Promise<void> {
    const root = workspaceIdentity(cwd);
    const runs = [...this.active].filter(
      ([, run]) => run.cwd === root && run.sessionId === sessionId,
    );
    await Promise.all(runs.map(async ([id]) => this.cancel(cwd, id)));
    await Promise.allSettled(runs.map(([, run]) => run.done));
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const run of this.active.values())
      run.controller.abort(new Error("Notebook execution interrupted by server shutdown"));
    await Promise.allSettled([...this.active.values()].map(({ done }) => done));
  }

  async recover(): Promise<void> {
    for (const record of await this.executions.runningNotebookRuns()) {
      const pid = record.runtime.owner_pid;
      const identity = typeof pid === "number" ? ownerProcessIdentity(pid, process.platform) : null;
      if (identity && JSON.stringify(identity) === JSON.stringify(record.runtime.owner_identity))
        continue;
      await this.executions.finish(record.workspace_id, record.execution_id, {
        producer,
        status: "interrupted",
        result: { error: "Notebook execution was interrupted when the server stopped" },
      });
    }
  }

  private async run(
    cwd: string,
    sessionId: string,
    id: string,
    operation: Submission,
    signal: AbortSignal,
  ): Promise<void> {
    let progress = { current: 0, total: operation.params.cell_ids.length };
    let stdout = "";
    let stderr = "";
    let output = "";
    const cellExecutionIds: string[] = [];
    const observedPaths = new Set<string>();
    const written = new Map<string, ExecutionRecord["files"]["written"][number]>();
    const artifacts = new Map<string, ExecutionRecord["artifacts"][number]>();
    let status: FinishExecutionInput["status"] = "succeeded";
    let error: string | undefined;
    let publishErrors: BackgroundExecutionResult["artifact_publish_errors"];
    try {
      signal.throwIfAborted();
      if ((await this.executions.get(cwd, id))?.status !== "running") return;
      const result = await runWorkspaceNotebookCells(
        id,
        operation.params,
        signal,
        undefined,
        {
          cwd,
          sessionId,
          operationId: operation.operationId,
          sandboxGrant: operation.grant,
          observeWorkspaceChanges: true,
          onCell: async (cell, measurement) => {
            const execution = executionRecordSchema.safeParse(cell.execution);
            progress = measurement;
            if (execution.success) {
              const value = execution.data;
              cellExecutionIds.push(value.execution_id);
              const observed = value.result.workspace_changes_observed;
              if (Array.isArray(observed)) {
                for (const path of observed) if (typeof path === "string") observedPaths.add(path);
              }
              for (const file of value.files.written) written.set(file.path, file);
              for (const artifact of value.artifacts)
                artifacts.set(`${artifact.artifact_id}:${artifact.version}`, artifact);
            } else if (typeof cell.execution_id === "string")
              cellExecutionIds.push(cell.execution_id);
            const warnings =
              cell.artifact_publish_errors ??
              (execution.success ? execution.data.result.artifact_publish_errors : undefined);
            const artifactName = operation.params.result_artifact;
            if (artifactName && Array.isArray(warnings)) {
              const warning = warnings.find((item) => item?.path === artifactName);
              if (typeof warning?.error === "string")
                publishErrors = [
                  { path: artifactName, error: warning.error.slice(0, artifactPublishErrorLimit) },
                ];
            }
            if (typeof cell.stdout === "string") stdout = (stdout + cell.stdout).slice(-32_000);
            if (typeof cell.stderr === "string") stderr = (stderr + cell.stderr).slice(-32_000);
            if (typeof cell.result === "string")
              output = (output + cell.result + "\n").slice(-32_000);
            if (cell.ok === false || cell.notebook_output_persisted === false) {
              status =
                cell.status === "timed_out"
                  ? "timed_out"
                  : cell.interrupted === true
                    ? "interrupted"
                    : "failed";
              error = String(
                cell.notebook_output_persistence_error ?? cell.error ?? "Notebook cell failed",
              ).slice(0, 4000);
            }
            await this.executions.updateNotebookRun(
              cwd,
              id,
              {
                progress,
                cell_execution_ids: cellExecutionIds,
                stdout_preview: stdout,
                stderr_preview: stderr,
                output_preview: output,
                workspace_changes_observed: [...observedPaths],
                ...(publishErrors ? { artifact_publish_errors: publishErrors } : {}),
                ...(error ? { error } : {}),
              },
              { read: [], written: [...written.values()] },
              [...artifacts.values()],
            );
          },
        },
        notebookApiRequest(this.getBackendUrl, this.token),
      );
      signal.throwIfAborted();
      if ("isError" in result && result.isError)
        throw new Error(String(result.details.error ?? "Notebook execution failed"));
    } catch (failure) {
      status =
        signal.reason?.name === "TimeoutError" ||
        signal.reason?.message === "Execution time budget exhausted"
          ? "timed_out"
          : this.stopping
            ? "interrupted"
            : signal.aborted
              ? "cancelled"
              : "failed";
      error = (failure instanceof Error ? failure.message : String(failure)).slice(0, 4000);
    }
    const record = await this.executions.finish(cwd, id, {
      producer,
      status,
      result: {
        progress,
        cell_execution_ids: cellExecutionIds,
        ...(publishErrors ? { artifact_publish_errors: publishErrors } : {}),
        ...(error ? { error } : {}),
      },
    });
    if (record)
      await this.events.publish(cwd, sessionId, {
        type: "status.updated",
        status: id,
        turnId: operation.turnId,
        executionId: id,
        message: `${operation.description} · ${record.status} (${id})`,
        artifacts: record.artifacts,
      });
  }
}
