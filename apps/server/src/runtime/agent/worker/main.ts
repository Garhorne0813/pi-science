import { configPath } from "../../../storage/persistence.js";
import { SqliteStateStore } from "../../../storage/sqlite/state-store.js";
import type { RuntimeResult } from "../agent-runtime-types.js";
import { workerRequestSchema, type WorkerEvent } from "./protocol.js";
import { SessionRuntime } from "./session-runtime.js";
import { EnvironmentBridge } from "./environment-bridge.js";
import { ApprovalBridge } from "./approval-bridge.js";

let runtime: SessionRuntime | undefined;
let executionStore: SqliteStateStore | undefined;
let shuttingDown = false;
const approvals = new ApprovalBridge(send);
const environments = new EnvironmentBridge(send);

function send(message: WorkerEvent): void {
  if (process.connected) process.send?.(message);
}

function errorResult(error: unknown): RuntimeResult {
  return {
    success: false,
    code: "worker_error",
    error: error instanceof Error ? error.message : String(error),
  };
}

async function handle(input: unknown): Promise<void> {
  const decoded = workerRequestSchema.safeParse(input);
  if (!decoded.success) {
    const requestId =
      input && typeof input === "object" && "requestId" in input ? input.requestId : undefined;
    if (typeof requestId === "string" && requestId)
      send({
        type: "result",
        requestId,
        result: { success: false, code: "invalid_ipc", error: "invalid worker request" },
      });
    else send({ type: "fatal", error: "invalid worker request without correlation identity" });
    return;
  }
  const message = decoded.data;
  if (message.type === "environment_result") {
    environments.receive(message);
    return;
  }
  if (message.type === "approval_granted") {
    approvals.grant(message.id);
    return;
  }
  if (message.type === "shutdown") {
    await shutdown();
    return;
  }
  try {
    if (message.type === "initialize") {
      if (runtime) throw new Error("worker is already initialized");
      executionStore = new SqliteStateStore({
        path: message.options.executionDatabasePath ?? configPath("state.sqlite"),
      });
      runtime = await SessionRuntime.open(
        message.options,
        (event) => send({ type: "runtime_event", event }),
        (error) => {
          send({ type: "fatal", error: error instanceof Error ? error.message : String(error) });
          process.exit(1);
        },
        approvals.acquire,
        executionStore,
        message.options.environmentOperations ? environments.request : undefined,
        message.options.backgroundBash ? environments.requestBackgroundBash : undefined,
        (running, notifications, ready, recovering) =>
          send({ type: "execution_activity", running, notifications, ready, recovering }),
      );
      send({ type: "ready", sessionId: runtime.sessionId });
      send({
        type: "result",
        requestId: message.requestId,
        result: { success: true, data: { sessionId: runtime.sessionId } },
      });
      return;
    }
    if (!runtime) throw new Error("worker is not initialized");
    if (message.type === "notification") {
      send({
        type: "result",
        requestId: message.requestId,
        result: runtime.notify(message.notification, message.params),
      });
      return;
    }
    const result = await runtime.command(message.command, message.params);
    send({ type: "result", requestId: message.requestId, result });
  } catch (error) {
    send({ type: "result", requestId: message.requestId, result: errorResult(error) });
  }
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await runtime?.close();
  } catch (error) {
    send({ type: "fatal", error: String(error) });
  }
  await executionStore?.close().catch((error) => send({ type: "fatal", error: String(error) }));
  process.exit(0);
}

process.on("message", (message: unknown) => {
  void handle(message);
});
process.once("disconnect", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});
process.once("uncaughtException", (error) => {
  send({ type: "fatal", error: error.message });
  process.exit(1);
});
process.once("unhandledRejection", (error) => {
  send({ type: "fatal", error: String(error) });
  process.exit(1);
});
