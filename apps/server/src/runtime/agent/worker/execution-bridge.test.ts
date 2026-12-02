import { expect, it, vi } from "vitest";
import { ExecutionBridge } from "./execution-bridge.js";
import { MAX_EXECUTION_REQUESTS, type ExecutionRequest } from "./execution-contract.js";

const exists = { action: "exists", operationId: "operation", invocationId: "invocation" } as const;

it("bounds outstanding requests and clears them on disconnect", async () => {
  const sent: ExecutionRequest[] = [];
  const bridge = new ExecutionBridge((request) => sent.push(request));
  const requests = Array.from({ length: MAX_EXECUTION_REQUESTS }, () => bridge.request(exists));
  const settlements = Promise.allSettled(requests.slice(1));
  await expect(bridge.request(exists)).rejects.toThrow("overloaded");
  expect(sent).toHaveLength(MAX_EXECUTION_REQUESTS);
  bridge.receive({ type: "execution_result", id: sent[0]!.id, result: { value: false } });
  await expect(requests[0]).resolves.toBe(false);
  bridge.disconnect();
  expect(await settlements).toEqual(
    requests.slice(1).map(() => ({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringContaining("outcome unknown") }),
    })),
  );
  await expect(bridge.request(exists)).rejects.toThrow("disconnected");
});

it("reports timeout as unknown and ignores a late acknowledgement", async () => {
  vi.useFakeTimers();
  try {
    const sent: ExecutionRequest[] = [];
    const bridge = new ExecutionBridge((request) => sent.push(request));
    const timedOut = expect(bridge.request(exists)).rejects.toThrow("outcome unknown");
    await vi.advanceTimersByTimeAsync(30_000);
    await timedOut;
    expect(sent).toHaveLength(1);
    bridge.receive({ type: "execution_result", id: sent[0]!.id, result: { value: true } });
    const subsequent = bridge.request(exists);
    bridge.receive({ type: "execution_result", id: sent[1]!.id, result: { value: false } });
    await expect(subsequent).resolves.toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
