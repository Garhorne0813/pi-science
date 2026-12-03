import {
  ExecutionAlreadyRecordedError,
  executionIdFor,
  type ExecutionRepository,
} from "../executions/execution-repository.js";
import { ExecutionRequestError, type RequestBashExecution } from "./worker/execution-contract.js";

interface ExecutionOwner {
  cwd: string;
  sessionId: string;
  candidateId?: string;
}

export function bindBashExecutions(
  repository: Pick<ExecutionRepository, "get" | "start" | "finish">,
  owner: ExecutionOwner,
): RequestBashExecution {
  return async (operation) => {
    const { operationId, invocationId } = operation;
    const id = executionIdFor("bash", owner.sessionId, operationId, invocationId);
    if (operation.action === "start") {
      try {
        await repository.start(
          owner.cwd,
          {
            execution_id: id,
            kind: "tool",
            surface: "local",
            producer: "bash",
            correlation: {
              session_id: owner.sessionId,
              operation_id: operationId,
              tool_call_id: invocationId,
              ...(owner.candidateId ? { candidate_id: owner.candidateId } : {}),
            },
            request: operation.request,
            runtime: operation.runtime,
          },
          { requireNew: true },
        );
      } catch (error) {
        if (error instanceof ExecutionAlreadyRecordedError)
          throw new ExecutionRequestError("REJECTED", error.message);
        throw error;
      }
      return true;
    }
    const record = await repository.get(owner.cwd, id);
    if (
      record &&
      (record.kind !== "tool" ||
        record.producer !== "bash" ||
        record.correlation.session_id !== owner.sessionId ||
        record.correlation.operation_id !== operationId ||
        record.correlation.tool_call_id !== invocationId ||
        record.correlation.candidate_id !== owner.candidateId)
    )
      throw new ExecutionRequestError(
        "REJECTED",
        "Execution record does not belong to this invocation",
      );
    if (operation.action === "exists") return record !== null;
    if (operation.action === "settled") return record?.status === operation.status;
    if (!record)
      throw new ExecutionRequestError("REJECTED", "Execution admission record is missing");
    const saved = await repository.finish(owner.cwd, id, {
      producer: "bash",
      status: operation.status,
      result: operation.result,
      files: operation.files,
      artifacts: operation.artifacts,
    });
    if (!saved) throw new Error("Execution settlement record is missing");
    if (saved.status !== operation.status)
      throw new ExecutionRequestError(
        "REJECTED",
        `Execution already settled as ${saved.status}; cannot settle as ${operation.status}`,
      );
    return true;
  };
}
