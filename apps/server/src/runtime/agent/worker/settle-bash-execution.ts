import {
  ExecutionRequestError,
  type BashExecutionOperation,
  type RequestBashExecution,
} from "./execution-contract.js";

const FIRST_OVERLOAD_DELAY_MS = 250;
const LAST_OVERLOAD_DELAY_MS = 2_000;

export async function settleBashExecution(
  request: RequestBashExecution,
  settlement: Extract<BashExecutionOperation, { action: "finish" }>,
): Promise<void> {
  const { operationId, invocationId, status } = settlement;
  let operation = settlement;
  let overloadDelay = FIRST_OVERLOAD_DELAY_MS;
  while (true) {
    try {
      await request(operation);
      return;
    } catch (error) {
      if (!(error instanceof ExecutionRequestError)) throw error;
      if (error.code === "OVERLOADED" && overloadDelay <= LAST_OVERLOAD_DELAY_MS) {
        // Admission rejected this write before dispatch. Wait for capacity and send it again.
        await new Promise<void>((resolve) => setTimeout(resolve, overloadDelay));
        overloadDelay *= 2;
        continue;
      }
      if (error.code === "PAYLOAD_TOO_LARGE" && operation === settlement) {
        operation = {
          action: "finish",
          operationId,
          invocationId,
          status,
          result: { evidence_omitted: "settlement_payload_too_large" },
        };
        continue;
      }
      if (error.code === "OUTCOME_UNKNOWN") {
        // Reconcile on the durable invocation ID. Never issue another write after an ambiguous ACK.
        if (
          await request({ action: "settled", operationId, invocationId, status }).catch(() => false)
        )
          return;
      }
      throw error;
    }
  }
}
