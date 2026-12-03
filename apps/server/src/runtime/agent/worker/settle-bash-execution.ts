import {
  ExecutionRequestError,
  type BashExecutionOperation,
  type RequestBashExecution,
} from "./execution-contract.js";

export async function settleBashExecution(
  request: RequestBashExecution,
  settlement: Extract<BashExecutionOperation, { action: "finish" }>,
): Promise<void> {
  const { operationId, invocationId, status } = settlement;
  async function finish(operation: typeof settlement): Promise<void> {
    try {
      await request(operation);
    } catch (error) {
      if (error instanceof ExecutionRequestError && error.code === "OUTCOME_UNKNOWN") {
        // Reconcile on the durable invocation ID. Never issue another write after an ambiguous ACK.
        if (
          await request({ action: "settled", operationId, invocationId, status }).catch(() => false)
        )
          return;
      }
      throw error;
    }
  }

  try {
    await finish(settlement);
  } catch (error) {
    if (!(error instanceof ExecutionRequestError) || error.code !== "PAYLOAD_TOO_LARGE")
      throw error;
    await finish({
      action: "finish",
      operationId,
      invocationId,
      status,
      result: { evidence_omitted: "settlement_payload_too_large" },
    });
  }
}
