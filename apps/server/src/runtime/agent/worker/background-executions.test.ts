import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BackgroundExecutions } from "./background-executions.js";
import type { RequestBackgroundExecution } from "./background-bash-contract.js";

const executionId = "exec_0123456789abcdef01234567";
const taskId = createHash("sha256").update(executionId).digest("hex");
const completed = { execution_id: executionId, status: "succeeded", tool: "bash" } as const;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

it("keeps a collected execution out of a stale reconciliation scan", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-background-reconcile-"));
  const list = gate();
  const acknowledge = gate();
  let acknowledgements = 0;
  const wake = vi.fn();
  const activity = vi.fn();
  const request = vi.fn<RequestBackgroundExecution>(async ({ action }) => {
    if (action === "execution_notifications") {
      await list.wait;
      return [completed];
    }
    if (action === "execution_acknowledge") {
      if (++acknowledgements === 1) await acknowledge.wait;
      return [];
    }
    if (action === "execution_wait") return completed;
    throw new Error(`Unexpected execution request: ${action}`);
  });
  const executions = new BackgroundExecutions(cwd, "session", activity, wake, request);
  let collected: Promise<void> | undefined;
  try {
    await executions.restoreNotifications();
    collected = executions.managedResultCollected(completed, "manual");
    await vi.waitFor(() => expect(acknowledgements).toBe(1));

    // The list already contained this execution before the server processed the collect.
    list.release();
    await vi.waitFor(() => {
      expect(activity).toHaveBeenLastCalledWith(false, false, false, false);
    });
    acknowledge.release();
    await collected;

    expect(request.mock.calls.map(([operation]) => operation.action)).not.toContain(
      "execution_wait",
    );
    expect(wake).not.toHaveBeenCalled();
    expect(await executions.notificationIsPending(taskId)).toBe(false);
  } finally {
    list.release();
    acknowledge.release();
    await collected?.catch(() => undefined);
    await executions.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it("finishes a manual collect before a stale observer response returns", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-background-observe-"));
  const response = gate();
  const wake = vi.fn();
  const activity = vi.fn();
  const request = vi.fn<RequestBackgroundExecution>(async ({ action }) => {
    if (action === "execution_wait") {
      await response.wait;
      return completed;
    }
    if (action === "execution_acknowledge") return [];
    throw new Error(`Unexpected execution request: ${action}`);
  });
  const executions = new BackgroundExecutions(cwd, "session", activity, wake, request);
  let collected: Promise<void> | undefined;
  try {
    await executions.trackManaged("bash", { ...completed, status: "running" }, "source");
    const collectCompleted = vi.fn();
    collected = executions.managedResultCollected(completed, "manual").then(collectCompleted);
    await vi.waitFor(() => expect(collectCompleted).toHaveBeenCalledOnce());

    response.release();
    await vi.waitFor(() => {
      expect(activity).toHaveBeenLastCalledWith(false, false, false, false);
    });
    expect(wake).not.toHaveBeenCalled();
    expect(executions.pendingNotifications()).toEqual([]);
    expect(await executions.notificationIsPending(taskId)).toBe(false);
  } finally {
    response.release();
    await collected?.catch(() => undefined);
    await executions.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

it("preserves a consumed notice when its delivery run collects the result", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-background-delivery-"));
  const wake = vi.fn();
  const discard = vi.fn(async () => {});
  const consumed = vi.fn(async () => true);
  const request = vi.fn<RequestBackgroundExecution>(async ({ action }) => {
    if (action === "execution_wait") return completed;
    if (action === "execution_acknowledge") return [];
    throw new Error(`Unexpected execution request: ${action}`);
  });
  const executions = new BackgroundExecutions(
    cwd,
    "session",
    vi.fn(),
    wake,
    request,
    discard,
    consumed,
  );
  try {
    await executions.trackManaged("bash", { ...completed, status: "running" }, "source");
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    await executions.recordNotificationAttempt(taskId, {
      operationId: "delivery",
      revision: 1,
      active: true,
    });

    await executions.managedResultCollected(completed, "delivery");
    expect(consumed).toHaveBeenCalledExactlyOnceWith(taskId, "delivery");
    expect(await executions.notificationIsPending(taskId)).toBe(true);
    expect(discard).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([operation]) => operation.action)).toEqual(["execution_wait"]);

    await executions.managedResultCollected(completed, "manual");
    expect(await executions.notificationIsPending(taskId)).toBe(false);
    expect(discard).toHaveBeenCalledExactlyOnceWith(taskId);
    expect(request.mock.calls.map(([operation]) => operation.action)).toEqual([
      "execution_wait",
      "execution_acknowledge",
    ]);
  } finally {
    await executions.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
