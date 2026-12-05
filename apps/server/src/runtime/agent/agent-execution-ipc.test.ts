import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { SqliteAdmissionError } from "../../storage/sqlite/errors.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { ExecutionRepository, executionIdFor } from "../executions/execution-repository.js";
import { AgentRuntimeManager } from "./agent-runtime-manager.js";
import type { BashExecutionOperation, ExecutionResponse } from "./worker/execution-contract.js";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it("holds the session fence through worker exit and classifies a committed write with a lost ACK", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-science-execution-ipc-exit-"));
  const sessionsRoot = join(cwd, ".pi-science", "agent-sessions");
  const store = new SqliteStateStore({ path: join(cwd, "state.sqlite") });
  const repository = new ExecutionRepository(store);
  const first = new AgentRuntimeManager(undefined, repository);
  const second = new AgentRuntimeManager(undefined, repository);
  const options = { cwd, sessionsRoot, model: { provider: "openai", modelId: "gpt-4.1-mini" } };
  const writeGate = gate();
  try {
    await mkdir(sessionsRoot, { recursive: true });
    await store.start();
    const runtime = await first.start("old", options);
    const acknowledgements = vi.spyOn(runtime.child, "send");
    const start = repository.start.bind(repository);
    const admission = vi.spyOn(repository, "start");
    const submit = (operation: BashExecutionOperation) => {
      const id = randomUUID();
      runtime.child.emit("message", { type: "execution_request", id, operation });
      return id;
    };
    const waitForResult = (id: string, result: Partial<ExecutionResponse["result"]>) =>
      vi.waitFor(() =>
        expect(acknowledgements).toHaveBeenCalledWith(
          expect.objectContaining({ id, result: expect.objectContaining(result) }),
          expect.any(Function),
        ),
      );
    admission.mockRejectedValueOnce(new SqliteAdmissionError("SQLITE_OVERLOADED"));
    const overloaded = submit({
      action: "start",
      operationId: "operation",
      invocationId: "overloaded",
      request: {},
      runtime: {},
    });
    await waitForResult(overloaded, { code: "OVERLOADED" });
    expect(
      await repository.get(
        cwd,
        executionIdFor("bash", runtime.sessionId, "operation", "overloaded"),
      ),
    ).toBeNull();

    admission.mockImplementationOnce(async (...args) => {
      await start(...args);
      throw new Error("Storage acknowledgement lost");
    });
    const lostKey = { operationId: "operation", invocationId: "lost-ack" };
    const lost = submit({ ...lostKey, action: "start", request: {}, runtime: {} });
    await waitForResult(lost, { code: "OUTCOME_UNKNOWN" });
    expect(
      await repository.get(cwd, executionIdFor("bash", runtime.sessionId, "operation", "lost-ack")),
    ).toMatchObject({ status: "running" });

    const finish = repository.finish.bind(repository);
    vi.spyOn(repository, "finish").mockImplementationOnce(async (...args) => {
      await finish(...args);
      throw new Error("Settlement acknowledgement lost");
    });
    const settled = submit({ ...lostKey, action: "finish", status: "succeeded", result: {} });
    await waitForResult(settled, { code: "OUTCOME_UNKNOWN" });
    const check = submit({ ...lostKey, action: "settled", status: "succeeded" });
    await waitForResult(check, { value: true });

    const entered = gate();
    admission.mockImplementationOnce(async (...args) => {
      entered.release();
      await writeGate.promise;
      return start(...args);
    });
    const delayed = submit({
      action: "start",
      operationId: "operation",
      invocationId: "delayed",
      request: {},
      runtime: {},
    });
    await entered.promise;
    const exited = once(runtime, "exit");
    runtime.child.kill("SIGKILL");
    await exited;
    const reopen = { ...options, sessionId: runtime.sessionId };
    await expect(second.start("replacement", reopen)).rejects.toThrow("another manager");
    const executionId = executionIdFor("bash", runtime.sessionId, "operation", "delayed");
    expect(await repository.get(cwd, executionId)).toBeNull();

    writeGate.release();
    await first.shutdownAll();
    expect(await repository.get(cwd, executionId)).toMatchObject({ status: "running" });
    expect(acknowledgements).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: delayed }),
      expect.any(Function),
    );
    expect((await second.start("replacement", reopen)).sessionId).toBe(runtime.sessionId);
  } finally {
    writeGate.release();
    await Promise.allSettled([first.shutdownAll(), second.shutdownAll()]);
    await store.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 25_000);
