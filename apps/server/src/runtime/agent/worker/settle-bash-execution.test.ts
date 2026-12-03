import { expect, it, vi } from "vitest";
import { ExecutionRequestError, type RequestBashExecution } from "./execution-contract.js";
import { settleBashExecution } from "./settle-bash-execution.js";

const key = { operationId: "operation", invocationId: "invocation" };
const settlement = { action: "finish", status: "succeeded", ...key, result: {} } as const;

it.each(["succeeded", "failed"] as const)(
  "records a minimal %s settlement after definite size rejection",
  async (status) => {
    const request = vi
      .fn<RequestBashExecution>()
      .mockRejectedValueOnce(new ExecutionRequestError("PAYLOAD_TOO_LARGE", "too large"))
      .mockResolvedValueOnce(true);
    const full = { ...settlement, status, result: { output_preview: "evidence" } };
    await settleBashExecution(request, full);
    expect(request.mock.calls).toEqual([
      [full],
      [{ ...settlement, status, result: { evidence_omitted: "settlement_payload_too_large" } }],
    ]);
  },
);

it.each([true, false])(
  "reconciles an unknown result without a second write (settled: %s)",
  async (stored) => {
    const error = new ExecutionRequestError("OUTCOME_UNKNOWN", "acknowledgement lost");
    const request = vi
      .fn<RequestBashExecution>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(stored);
    const result = settleBashExecution(request, settlement);
    if (stored) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toBe(error);
    expect(request.mock.calls).toEqual([
      [settlement],
      [{ action: "settled", ...key, status: "succeeded" }],
    ]);
  },
);

it.each(["succeeded", "failed"] as const)(
  "backs off on definite overload and records the %s settlement when capacity returns",
  async (status) => {
    vi.useFakeTimers();
    try {
      const overload = new ExecutionRequestError("OVERLOADED", "execution storage is overloaded");
      const request = vi
        .fn<RequestBashExecution>()
        .mockRejectedValueOnce(overload)
        .mockRejectedValueOnce(overload)
        .mockResolvedValueOnce(true);
      const operation = { ...settlement, status };
      const result = settleBashExecution(request, operation);
      await vi.advanceTimersByTimeAsync(249);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toBeUndefined();
      expect(request.mock.calls).toEqual([[operation], [operation], [operation]]);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("stops retrying on sustained overload", async () => {
  vi.useFakeTimers();
  try {
    const overload = new ExecutionRequestError("OVERLOADED", "execution storage is overloaded");
    const request = vi.fn<RequestBashExecution>().mockRejectedValue(overload);
    const rejected = expect(settleBashExecution(request, settlement)).rejects.toBe(overload);
    await vi.runAllTimersAsync();
    await rejected;
    expect(request).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});

it("does not retry a definite ownership rejection", async () => {
  const error = new ExecutionRequestError(
    "REJECTED",
    "execution record does not belong to this invocation",
  );
  const request = vi.fn<RequestBashExecution>().mockRejectedValue(error);
  await expect(settleBashExecution(request, settlement)).rejects.toBe(error);
  expect(request).toHaveBeenCalledTimes(1);
});
