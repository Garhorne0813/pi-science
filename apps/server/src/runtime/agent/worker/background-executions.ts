import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { Type, type TSchema } from "typebox";
import type {
  BackgroundExecutionResult,
  RequestBackgroundExecution,
} from "./background-bash-contract.js";
import { workspaceFile, writeJsonAtomic } from "../../../storage/persistence.js";

type Tool = AgentHarnessTool<{ env: NodeExecutionEnv }>;
type Result = Awaited<ReturnType<Tool["execute"]>>;
type Task = {
  task_id: string;
  tool: string;
  description?: string;
  execution_id?: string;
  source_operation_id?: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted" | "timed_out";
  result?: Result;
  error?: string;
  notification_pending?: true;
  notification_attempt?: { operationId: string; revision: number; model?: string; active?: true };
};
type ActiveTask = {
  task: Task;
  controller: AbortController;
  ready: () => void;
  finished: Promise<Task>;
  progress?: unknown;
};

const taskIdPattern = "^[a-f0-9]{64}$";
const waitParameter = () => Type.Optional(Type.Number({ minimum: 0, maximum: 600 }));
const maxActiveTasks = 4;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function taskResult(task: Task, includeResult = false, progress?: unknown): Result {
  const {
    result,
    source_operation_id: _source,
    notification_pending: _pending,
    notification_attempt: _attempt,
    ...details
  } = task;
  return {
    content: [
      { type: "text", text: JSON.stringify(details) },
      ...(includeResult ? (result?.content ?? []) : []),
    ],
    details: {
      ...details,
      ...(includeResult && result ? { result: result.details } : {}),
      ...(progress === undefined ? {} : { progress }),
    },
  };
}

function managedStatus(status: BackgroundExecutionResult["status"]): Task["status"] {
  if (status === "pending") return "running";
  if (status === "succeeded") return "completed";
  if (status === "lost") return "interrupted";
  return status;
}

async function waitFor<T>(work: Promise<T>, seconds: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (seconds === 0) return undefined;
  const timer = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  try {
    return await Promise.race([work, delay(seconds * 1000, undefined, { signal: waitSignal })]);
  } finally {
    timer.abort();
  }
}

/** Owns opt-in Bash and Notebook executions for one session, across conversation turns. */
export class BackgroundExecutions {
  private readonly directory: string;
  private readonly active = new Map<string, ActiveTask>();
  private readonly managed = new Map<
    string,
    { controller: AbortController; finished: Promise<void> }
  >();
  private readonly retryingManaged = new Set<string>();
  private readonly reconciliationAbort = new AbortController();
  private reconciliation?: Promise<void>;
  private reconciliationRequested = false;
  private readonly notifications = new Map<string, Task>();
  private readonly deferred = new Set<string>();
  private closed = false;
  private notificationWrites: Promise<unknown> = Promise.resolve();

  constructor(
    cwd: string,
    sessionId: string,
    private readonly activity: (
      running: boolean,
      notifications: boolean,
      ready: boolean,
      recovering: boolean,
    ) => void,
    private readonly wake: () => void,
    private readonly requestManaged?: RequestBackgroundExecution,
    private readonly discardQueuedNotice?: (taskId: string) => Promise<void>,
    private readonly noticeConsumed?: (taskId: string, operationId: string) => Promise<boolean>,
  ) {
    this.directory = workspaceFile(cwd, `agent-executions/${digest(sessionId)}`);
  }

  private get executing(): boolean {
    return this.active.size > 0 || this.managed.size > this.retryingManaged.size;
  }

  get busy(): boolean {
    return this.executing || this.notifications.size > this.deferred.size;
  }

  private publishActivity(): void {
    const recovering = this.retryingManaged.size > 0 || this.reconciliation !== undefined;
    this.activity(
      this.executing,
      this.notifications.size > 0 || recovering,
      this.notifications.size > this.deferred.size,
      recovering,
    );
  }

  readonly ready = (invocationId: string): void => {
    this.active.get(digest(invocationId))?.ready();
  };

  private async load(id: string): Promise<Task | undefined> {
    const task = await readFile(join(this.directory, `${id}.json`), "utf8").then(
      (value) => JSON.parse(value) as Task,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (task?.status === "running" && !task.execution_id && !this.active.has(id)) {
      // A different worker can observe a crashed execution but must not replay side effects.
      return {
        ...task,
        status: "interrupted",
        error: "The worker exited before recording a result",
      };
    }
    return task;
  }

  private save(task: Task): Promise<void> {
    return writeJsonAtomic(join(this.directory, `${task.task_id}.json`), task, { mode: 0o600 });
  }

  private async taskIds(): Promise<Set<string>> {
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    return new Set([
      ...this.active.keys(),
      ...names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map((name) => name.slice(0, -5)),
    ]);
  }

  async restoreNotifications(): Promise<void> {
    for (const id of await this.taskIds()) {
      const task = await this.load(id);
      if (task?.notification_pending) this.notifications.set(id, task);
      if (task?.status === "running" && task.execution_id)
        this.watchManaged(task, task.execution_id);
    }
    this.scheduleManagedReconciliation();
    this.publishActivity();
  }

  scheduleManagedReconciliation(): void {
    const request = this.requestManaged;
    if (this.closed || !request) return;
    this.reconciliationRequested = true;
    if (this.reconciliation) return;

    const { signal } = this.reconciliationAbort;
    this.reconciliation = Promise.resolve()
      .then(async () => {
        let retryMs = 1_000;
        while (this.reconciliationRequested && !signal.aborted) {
          this.reconciliationRequested = false;
          try {
            const due = await request({ action: "execution_notifications" }, signal);
            if (!Array.isArray(due)) throw new Error("Invalid background notification list");
            for (const execution of due) {
              signal.throwIfAborted();
              if (execution.tool)
                await this.trackManaged(
                  execution.tool,
                  execution,
                  execution.source_operation_id,
                  signal,
                );
            }
            retryMs = 1_000;
          } catch (error) {
            if (signal.aborted) return;
            this.reconciliationRequested = true;
            console.warn("Could not reconcile managed executions", error);
            await delay(retryMs, undefined, { signal, ref: false }).catch(() => undefined);
            retryMs = Math.min(retryMs * 2, 15_000);
          }
        }
      })
      .finally(() => {
        this.reconciliation = undefined;
        this.publishActivity();
        if (this.reconciliationRequested) this.scheduleManagedReconciliation();
      });
    this.publishActivity();
  }

  async trackManaged(
    tool: string,
    result: BackgroundExecutionResult,
    sourceOperationId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const acknowledged = await this.writeNotification(async () => {
      if (this.closed) return false;
      const id = digest(result.execution_id);
      const existing = await this.load(id);
      if (existing) {
        if (existing.status === "running") this.watchManaged(existing, result.execution_id);
        return existing.status !== "running" && !existing.notification_pending;
      }
      const task: Task = {
        task_id: id,
        tool,
        execution_id: result.execution_id,
        source_operation_id: sourceOperationId,
        status: "running",
      };
      await this.save(task);
      this.watchManaged(task, result.execution_id);
      return false;
    });
    if (acknowledged) await this.acknowledgeManaged(result.execution_id, signal);
  }

  private async acknowledgeManaged(executionId: string, signal?: AbortSignal): Promise<void> {
    await this.requestManaged?.({ action: "execution_acknowledge", executionId }, signal);
  }

  async notificationIsPending(id: string): Promise<boolean> {
    return (await this.load(id))?.notification_pending === true;
  }

  private watchManaged(task: Task, executionId: string): void {
    const request = this.requestManaged;
    if (!request || this.closed || this.managed.has(task.task_id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const finished = (async () => {
      let failures = 0;
      while (!signal.aborted) {
        try {
          const result = await request({ action: "execution_wait", executionId }, signal);
          signal.throwIfAborted();
          if (
            !("execution_id" in result) ||
            result.status === "pending" ||
            result.status === "running"
          )
            throw new Error("Invalid background execution completion");
          const acknowledge = await this.writeNotification(async () => {
            signal.throwIfAborted();
            const current = await this.load(task.task_id);
            if (!current) return false;
            if (current.status !== "running") return !current.notification_pending;
            const settled = { ...current, status: managedStatus(result.status) };
            if (settled.status !== "cancelled" && !result.unavailable)
              settled.notification_pending = true;
            await this.save(settled);
            if (!settled.notification_pending) return true;
            this.notifications.set(task.task_id, settled);
            this.wake();
            return false;
          });
          if (acknowledge) await this.acknowledgeManaged(executionId, signal);
          return;
        } catch (error) {
          if (signal.aborted) return;
          console.warn("Could not observe background execution", executionId, error);
          failures = Math.min(failures + 1, 5);
          if (failures === 5 && !this.retryingManaged.has(task.task_id)) {
            this.retryingManaged.add(task.task_id);
            this.publishActivity();
          }
          const retryMs = failures < 5 ? 1_000 * 2 ** (failures - 1) : 15_000;
          await delay(retryMs, undefined, { signal, ref: false }).catch(() => undefined);
        }
      }
    })().finally(() => {
      this.managed.delete(task.task_id);
      this.retryingManaged.delete(task.task_id);
      this.publishActivity();
    });
    this.managed.set(task.task_id, { controller, finished });
    this.publishActivity();
  }

  async managedResultCollected(
    result: BackgroundExecutionResult,
    operationId: string,
  ): Promise<void> {
    const id = digest(result.execution_id);
    const collected = await this.writeNotification(async () => {
      const task = await this.load(id);
      if (task?.notification_pending && (await this.isNoticeDelivery(task, operationId)))
        return undefined;
      // Persist a terminal record even if reconciliation has not registered the
      // execution yet. A stale list or observer response cannot reopen it.
      await this.clearNotification({
        ...(task ?? {
          task_id: id,
          execution_id: result.execution_id,
          tool: result.tool ?? "execution_control",
        }),
        status: managedStatus(result.status),
      });
      // The observer may be waiting for this lock to publish its result.
      // Signal it here without joining it.
      this.managed.get(id)?.controller.abort();
      return { discardQueued: task?.notification_pending === true };
    });
    if (!collected) return;
    if (collected.discardQueued) await this.discardQueuedNotice?.(id);
    await this.acknowledgeManaged(result.execution_id);
  }

  pendingNotifications(): Task[] {
    return [...this.notifications.values()].filter((task) => !this.deferred.has(task.task_id));
  }

  private writeNotification<T>(write: () => Promise<T>): Promise<T> {
    const result = this.notificationWrites.then(write);
    this.notificationWrites = result.catch(() => undefined);
    return result;
  }

  recordNotificationAttempt(
    id: string,
    attempt: NonNullable<Task["notification_attempt"]>,
  ): Promise<boolean> {
    return this.writeNotification(async () => {
      const task = this.notifications.get(id);
      if (!task) return false;
      const updated = { ...task, notification_attempt: attempt };
      await this.save(updated);
      this.notifications.set(id, updated);
      return true;
    });
  }

  deferNotification(id: string): void {
    this.deferred.add(id);
    this.publishActivity();
  }

  reconsiderDeferredNotifications(): void {
    if (!this.deferred.size) return;
    this.deferred.clear();
    this.publishActivity();
  }

  private async isNoticeDelivery(task: Task, operationId: string): Promise<boolean> {
    const attempt = task.notification_attempt;
    return (
      attempt?.operationId === operationId &&
      (!attempt.active || (await this.noticeConsumed?.(task.task_id, operationId)) === true)
    );
  }

  // Called inside writeNotification so durable and in-memory state change together.
  private async clearNotification(task: Task): Promise<void> {
    await this.save({ ...task, notification_pending: undefined, notification_attempt: undefined });
    this.notifications.delete(task.task_id);
    this.deferred.delete(task.task_id);
    this.publishActivity();
  }

  async acknowledgeNotification(id: string, collectingOperation?: string): Promise<void> {
    const acknowledged = await this.writeNotification(async () => {
      const task = this.notifications.get(id);
      if (
        !task ||
        (collectingOperation && (await this.isNoticeDelivery(task, collectingOperation)))
      )
        return;
      await this.clearNotification(task);
      return task;
    });
    if (!acknowledged) return;
    if (collectingOperation) await this.discardQueuedNotice?.(id);
    if (acknowledged.execution_id) await this.acknowledgeManaged(acknowledged.execution_id);
  }

  wrap(tool: Tool): Tool {
    const parameters = tool.parameters as TSchema & { properties: Record<string, TSchema> };
    return {
      ...tool,
      parameters: {
        ...parameters,
        properties: { ...parameters.properties, wait_seconds: waitParameter() },
      },
      description: `${tool.description}\nOmit wait_seconds to wait for completion. Set it to 0 to return a task ID after admission, or set a positive foreground wait limit before the same execution continues in the background. A detached task sends a completion notice to this conversation. The execution timeout still applies. Use execution_task to check, collect, or cancel the task.`,
      execute: async (callId, params, update, toolContext, invocation, context) => {
        const { wait_seconds: seconds, ...values } = params as {
          wait_seconds?: number;
          description?: string;
        };
        if (seconds === undefined)
          return tool.execute(callId, params, update, toolContext, invocation, context);
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 600)
          throw new Error("wait_seconds must be between 0 and 600");
        const id = digest(invocation.invocationId);
        const previous = this.active.get(id);
        if (previous) return taskResult(previous.task, false, previous.progress);
        const saved = await this.load(id);
        if (saved) {
          await this.acknowledgeNotification(id);
          return taskResult(saved, true);
        }
        const concurrent = this.active.get(id);
        if (concurrent) return taskResult(concurrent.task, false, concurrent.progress);
        context.abortSignal?.throwIfAborted();
        if (this.closed) throw new Error("Session worker is closed");
        if (this.active.size >= maxActiveTasks)
          throw new Error("This session already has four active execution tasks");

        const task: Task = {
          task_id: id,
          tool: tool.name,
          description: values.description,
          source_operation_id: invocation.operationId,
          status: "running",
        };
        const controller = new AbortController();
        const abort = () => controller.abort(context.abortSignal?.reason);
        context.abortSignal?.addEventListener("abort", abort, { once: true });
        let markReady!: () => void;
        const ready = new Promise<void>((resolve) => {
          markReady = resolve;
        });
        let detached = false;
        let producerSettled = false;
        let failure: { error: unknown } | undefined;
        const run = async (): Promise<Task> => {
          await this.save(task);
          try {
            controller.signal.throwIfAborted();
            const result = await tool.execute(
              callId,
              values,
              (value, options) => {
                const progress = (value.details as { progress?: unknown } | undefined)?.progress;
                if (progress !== undefined) active.progress = progress;
                if (!detached) update(value, options);
              },
              toolContext,
              invocation,
              { ...context, abortSignal: controller.signal },
            );
            const details = result.details as
              | {
                  execution_task_status?: "failed" | "timed_out";
                }
              | undefined;
            return {
              ...task,
              status: controller.signal.aborted
                ? "cancelled"
                : (details?.execution_task_status ??
                  ((result as Result & { isError?: boolean }).isError ? "failed" : "completed")),
              result,
            };
          } catch (error) {
            failure = { error };
            return {
              ...task,
              status: controller.signal.aborted
                ? "cancelled"
                : error instanceof Error && error.name === "ExecutionTimeoutError"
                  ? "timed_out"
                  : "failed",
              error: error instanceof Error ? error.message : String(error),
            };
          }
        };
        const finished = Promise.resolve()
          .then(run)
          .then(async (settled) => {
            producerSettled = true;
            if (detached && settled.status !== "cancelled") settled.notification_pending = true;
            await this.save(settled);
            if (settled.notification_pending) {
              this.notifications.set(id, settled);
              this.wake();
            }
            return settled;
          })
          .catch((error: unknown): Task => {
            failure = { error };
            return { ...task, status: "failed", error: String(error) };
          })
          .finally(() => {
            this.active.delete(id);
            this.publishActivity();
          });
        const active: ActiveTask = { task, controller, ready: markReady, finished };
        this.active.set(id, active);
        if (this.active.size === 1) this.publishActivity();
        try {
          // Approval stays foreground. Start counting the wait after the producer is ready.
          const admitted = await Promise.race([ready.then(() => true), finished.then(() => false)]);
          const settled = admitted
            ? await waitFor(finished, seconds, context.abortSignal)
            : await finished;
          // If completion already won and is committing its result, keep this
          // invocation foreground so completion is delivered exactly once.
          if (!settled && !producerSettled) {
            detached = true;
            return taskResult(task, false, active.progress);
          }
          const result = settled ?? (await finished);
          if (failure) throw failure.error;
          if (admitted && seconds === 0) return taskResult(result, true);
          return result.result ?? taskResult(result);
        } finally {
          context.abortSignal?.removeEventListener("abort", abort);
        }
      },
    };
  }

  controlTool(): Tool {
    return {
      name: "execution_task",
      label: "Execution tasks",
      description:
        "List, check status, collect results, or cancel this session's background Bash and Notebook tasks. Collection can wait for up to wait_seconds (default 30). If collection times out, the execution keeps running.",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("list"),
          Type.Literal("status"),
          Type.Literal("collect"),
          Type.Literal("cancel"),
        ]),
        task_id: Type.Optional(Type.String({ pattern: taskIdPattern })),
        wait_seconds: waitParameter(),
      }),
      execute: async (_id, params, _update, _toolContext, invocation, context) => {
        const {
          action,
          task_id: id,
          wait_seconds: seconds = 30,
        } = params as {
          action: string;
          task_id?: string;
          wait_seconds?: number;
        };
        if (action === "list") {
          const tasks = [];
          for (const taskId of await this.taskIds()) {
            const task = this.active.get(taskId)?.task ?? (await this.load(taskId));
            if (task && !task.execution_id) tasks.push(taskResult(task).details);
          }
          const details = { tasks };
          return { content: [{ type: "text", text: JSON.stringify(details) }], details };
        }
        if (!id || !new RegExp(taskIdPattern).test(id))
          throw new Error("A valid task_id is required");
        if (!Number.isFinite(seconds) || seconds < 0 || seconds > 600)
          throw new Error("wait_seconds must be between 0 and 600");
        const active = this.active.get(id);
        if (active) {
          if (action === "cancel") active.controller.abort(new Error("Execution task cancelled"));
          if (action === "collect" || action === "cancel") {
            const settled = await waitFor(active.finished, seconds, context.abortSignal);
            if (settled) {
              if (action === "collect")
                await this.acknowledgeNotification(id, invocation.operationId);
              return taskResult(settled, action === "collect");
            }
          }
          return taskResult(active.task, false, active.progress);
        }
        const task = await this.load(id);
        if (!task || task.execution_id)
          throw new Error("Execution task does not belong to this session or does not exist");
        if (action === "collect") await this.acknowledgeNotification(id, invocation.operationId);
        return taskResult(task, action === "collect");
      },
    };
  }

  cancelAll(): void {
    for (const { controller } of this.active.values())
      controller.abort(new Error("Execution task cancelled"));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.reconciliationAbort.abort();
    this.cancelAll();
    const pending = [...this.managed.values()];
    for (const { controller } of pending) controller.abort();
    await Promise.all([
      this.reconciliation,
      ...[...this.active.values(), ...pending].map(({ finished }) => finished),
    ]);
  }
}
