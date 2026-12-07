import { expect, it } from "vitest";
import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import { ExecutionRepository, executionIdFor } from "../executions/execution-repository.js";
import { bindBashExecutions } from "./bash-execution-handler.js";
import { executionRequestSchema } from "./worker/execution-contract.js";

it("scopes execution operations and admits a Bash invocation at most once", async () => {
  const store = new InMemorySqliteStateStore();
  try {
    await store.start();
    const repository = new ExecutionRepository(store);
    const cwd = process.cwd();
    const key = { operationId: "operation", invocationId: "invocation" };
    const owner = bindBashExecutions(repository, { cwd, sessionId: "owner" });
    const other = bindBashExecutions(repository, { cwd, sessionId: "other" });
    const start = { action: "start", ...key, request: {}, runtime: {} } as const;
    const finish = { action: "finish", ...key, status: "succeeded", result: {} } as const;
    const outcomes = await Promise.allSettled([owner(start), owner(start)]);
    expect(outcomes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(other({ action: "exists", ...key })).resolves.toBe(false);
    await expect(other(finish)).rejects.toThrow("admission record is missing");
    await expect(owner(finish)).resolves.toBe(true);
    expect(
      await repository.get(cwd, executionIdFor("bash", "owner", "operation", "invocation")),
    ).toMatchObject({ status: "succeeded", correlation: { session_id: "owner" } });
  } finally {
    await store.close();
  }
});

it("rejects worker-supplied scope, SQL and ambiguous identity components", () => {
  const request = (operation: unknown) =>
    executionRequestSchema.safeParse({
      type: "execution_request",
      id: "99a716c9-ca96-4f5f-9de0-dd0700e19d95",
      operation,
    });
  const exists = { action: "exists", operationId: "operation", invocationId: "invocation" };
  expect(request(exists).success).toBe(true);
  for (const operation of [
    { ...exists, cwd: "/other-workspace" },
    { ...exists, sessionId: "another-session" },
    { ...exists, action: "sql", sql: "SELECT 1" },
    { ...exists, operationId: "ab\0cd" },
  ])
    expect(request(operation).success).toBe(false);
});

it("acknowledges same-status settlement and rejects a conflicting terminal status", async () => {
  const store = new InMemorySqliteStateStore();
  try {
    await store.start();
    const repository = new ExecutionRepository(store);
    const cwd = process.cwd();
    const key = { operationId: "operation", invocationId: "invocation" };
    const settle = bindBashExecutions(repository, { cwd, sessionId: "owner" });
    await settle({ action: "start", ...key, request: {}, runtime: {} });

    const original = {
      action: "finish",
      ...key,
      status: "failed",
      result: { error: "first" },
    } as const;
    await expect(settle(original)).resolves.toBe(true);
    await expect(settle({ ...original, result: { error: "duplicate" } })).resolves.toBe(true);
    await expect(settle({ ...original, status: "succeeded" })).rejects.toMatchObject({
      code: "REJECTED",
    });
    await expect(settle({ action: "settled", ...key, status: "failed" })).resolves.toBe(true);
    await expect(settle({ action: "settled", ...key, status: "succeeded" })).resolves.toBe(false);
    expect(
      await repository.get(cwd, executionIdFor("bash", "owner", "operation", "invocation")),
    ).toMatchObject({ status: "failed", result: { error: "first" } });
  } finally {
    await store.close();
  }
});
