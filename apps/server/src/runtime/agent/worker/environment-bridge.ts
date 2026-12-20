import type {
  BackgroundExecutionOperation,
  RequestBackgroundExecution,
} from "./background-bash-contract.js";
import { randomUUID } from "node:crypto";
import type {
  EnvironmentBinding,
  EnvironmentOperation,
  EnvironmentResponse,
  WorkerEvent,
} from "./protocol.js";

export type RequestEnvironment = (
  operation: EnvironmentOperation,
  signal?: AbortSignal,
) => Promise<EnvironmentBinding | null>;

export class EnvironmentBridge {
  private readonly pending = new Map<string, (result: EnvironmentResponse["result"]) => void>();

  constructor(private readonly send: (event: WorkerEvent) => void) {}

  readonly request: RequestEnvironment = async (operation, signal) => {
    const result = await this.sendRequest(operation, signal);
    if ("binding" in result) return result.binding;
    throw new Error("Invalid environment response");
  };

  readonly requestBackgroundBash: RequestBackgroundExecution = async (operation, signal) => {
    const result = await this.sendRequest(operation, signal);
    if ("job" in result) return result.job;
    throw new Error("Invalid background Bash response");
  };

  private sendRequest(
    operation: EnvironmentOperation | BackgroundExecutionOperation,
    signal?: AbortSignal,
  ): Promise<Exclude<EnvironmentResponse["result"], { error: string }>> {
    signal?.throwIfAborted();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        this.send({ type: "environment_cancel", id });
        reject(signal?.reason ?? new Error("Environment request cancelled"));
      };
      this.pending.set(id, (result) => {
        cleanup();
        if ("error" in result) reject(new Error(result.error));
        else resolve(result);
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.send({ type: "environment_request", id, operation });
      if (signal?.aborted) abort();
    });
  }

  receive({ id, result }: EnvironmentResponse): void {
    this.pending.get(id)?.(result);
  }
}
