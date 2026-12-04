import { CoreStorageBridge } from "./core-storage-bridge.js";
import { ExecutionBridge } from "./execution-bridge.js";
import type { RuntimeResult } from "../agent-runtime-types.js";
import { workerRequestSchema, type WorkerEvent } from "./protocol.js";
import { SessionRuntime } from "./session-runtime.js";
import { EnvironmentBridge } from "./environment-bridge.js";
import { ApprovalBridge } from "./approval-bridge.js";

let runtime: SessionRuntime | undefined;
let shuttingDown = false;
const approvals = new ApprovalBridge(send);
const environments = new EnvironmentBridge(send);
const coreStorage = new CoreStorageBridge((event) => {
  if (!process.connected) throw new Error("Worker IPC is disconnected");
  send(event);
});
const executions = new ExecutionBridge((event) => {
  if (!process.connected) throw new Error("Worker IPC is disconnected");
  send(event);
});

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
  if (message.type === "core_storage_result") {
    coreStorage.receive(message);
    return;
  }
  if (message.type === "execution_result") {
    executions.receive(message);
    return;
  }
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
      runtime = await SessionRuntime.open(
        message.options,
        (event) => send({ type: "runtime_event", event }),
        (error) => {
          send({ type: "fatal", error: error instanceof Error ? error.message : String(error) });
          process.exit(1);
        },
        approvals.acquire,
        executions.request,
        message.options.environmentOperations ? environments.request : undefined,
        message.options.coreSessionId ? coreStorage.request : undefined,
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
  process.exit(0);
}

process.on("message", (message: unknown) => {
  void handle(message);
});
process.once("disconnect", () => {
  executions.disconnect();
  coreStorage.disconnect();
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
