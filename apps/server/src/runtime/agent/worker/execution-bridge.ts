import { randomUUID } from "node:crypto";
import {
  checkExecutionRequestSize,
  MAX_EXECUTION_REQUESTS,
  ExecutionRequestError,
  type ExecutionRequest,
  type ExecutionResponse,
  type RequestBashExecution,
} from "./execution-contract.js";

const REQUEST_TIMEOUT_MS = 30_000;

export class ExecutionBridge {
  private readonly pending = new Map<string, (result: ExecutionResponse["result"]) => void>();
  private disconnected = false;

  constructor(private readonly send: (message: ExecutionRequest) => void) {}

  readonly request: RequestBashExecution = async (operation) => {
    if (this.disconnected)
      throw new ExecutionRequestError("REJECTED", "Execution storage IPC is disconnected");
    if (this.pending.size >= MAX_EXECUTION_REQUESTS)
      throw new ExecutionRequestError("OVERLOADED", "Execution storage is overloaded");
    checkExecutionRequestSize(operation);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (result: ExecutionResponse["result"]) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if ("error" in result) reject(new ExecutionRequestError(result.code, result.error));
        else resolve(result.value);
      };
      const timer = setTimeout(
        () =>
          finish({
            code: "OUTCOME_UNKNOWN",
            error: "Execution storage request timed out; outcome unknown",
          }),
        REQUEST_TIMEOUT_MS,
      );
      this.pending.set(id, finish);
      try {
        this.send({ type: "execution_request", id, operation });
      } catch {
        finish({
          code: "OUTCOME_UNKNOWN",
          error: "Execution storage request could not be sent; outcome unknown",
        });
      }
    });
  };

  receive(response: ExecutionResponse): void {
    this.pending.get(response.id)?.(response.result);
  }

  disconnect(): void {
    this.disconnected = true;
    for (const finish of this.pending.values())
      finish({
        code: "OUTCOME_UNKNOWN",
        error: "Execution storage IPC disconnected; outcome unknown",
      });
  }
}
