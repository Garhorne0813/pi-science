import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { JobRepository } from "../../storage/sqlite/repositories/job-repository.js";
import { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import { InMemorySqliteStateStore, SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { JobCoordinator } from "./job-coordinator.js";
import { ProcessSupervisor } from "./job-process-supervisor.js";

const coordinators: JobCoordinator[] = [];
const stores: SqliteStateStore[] = [];
const directories: string[] = [];
beforeEach(() => vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host"));

afterEach(async () => {
  await Promise.allSettled(coordinators.splice(0).map((coordinator) => coordinator.shutdown()));
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
  vi.unstubAllEnvs();
});

describe("SQLite-backed job coordination", () => {
  it("leaves local process state alone when the scoped job lookup misses", async () => {
    const state = new InMemorySqliteStateStore();
    stores.push(state);
    await state.start();
    const repository = new JobRepository(state);
    const owner = new JobCoordinator(repository);
    coordinators.push(owner);
    const lookup = vi.spyOn(repository, "get").mockResolvedValueOnce(null);
    const localProcess = vi.spyOn(ProcessSupervisor.prototype, "get");
    try {
      const cwd = await mkdtemp(join(tmpdir(), "pi-science-sqlite-job-scope-"));
      directories.push(cwd);
      expect(await owner.cancel(cwd, "job_missing")).toBeNull();
      expect(lookup).toHaveBeenCalledWith(cwd, "job_missing");
      expect(localProcess).not.toHaveBeenCalled();
    } finally {
      localProcess.mockRestore();
      lookup.mockRestore();
    }
  });

  it("does not persist cancellation between spawn authorization and child registration", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-sqlite-job-race-"));
    directories.push(cwd);
    const state = new InMemorySqliteStateStore();
    stores.push(state);
    await state.start();
    const repository = new JobRepository(state, new WorkspaceRepository(state));
    const environment = {
      resolveExecutionEnvironment: async () => ({ variables: { ...process.env } }),
    };
    let releaseSpawn!: () => void;
    let enteredSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    const spawnEntered = new Promise<void>((resolve) => {
      enteredSpawn = resolve;
    });
    const owner = new JobCoordinator(repository, environment, {
      testBeforeAuthorizedSpawn: async () => {
        enteredSpawn();
        await spawnGate;
      },
    });
    const canceller = new JobCoordinator(repository, environment);
    coordinators.push(owner, canceller);

    const submitted = await owner.submit(cwd, {
      command: [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
    });
    await spawnEntered;
    let cancellationSettled = false;
    const cancellation = canceller.cancel(cwd, submitted.job_id).finally(() => {
      cancellationSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(cancellationSettled).toBe(false);
    expect((await repository.get(cwd, submitted.job_id))?.status).toBe("running");

    releaseSpawn();
    expect((await cancellation)?.status).toBe("cancelled");
    expect((await repository.get(cwd, submitted.job_id))?.status).toBe("cancelled");
  }, 15_000);
});

it("commits the terminal Job and Execution projection together and reopens both", async () => {
  const { ExecutionRepository } = await import("../executions/execution-repository.js");
  const cwd = await mkdtemp(join(tmpdir(), "pi-science-job-projection-restart-"));
  directories.push(cwd);
  const path = join(cwd, "state.sqlite");
  const state = new SqliteStateStore({ path });
  stores.push(state);
  await state.start();
  const executions = new ExecutionRepository(state);
  const finish = vi.spyOn(executions, "finish");
  const repository = new JobRepository(state);
  const owner = new JobCoordinator(repository, {
    resolveExecutionEnvironment: async () => ({ variables: { ...process.env } }),
  });
  coordinators.push(owner);
  const submitted = await owner.submit(cwd, {
    command: [process.execPath, "-e", ""],
    idempotency_key: "durable-key",
  });
  await owner.shutdown();
  const durable = await repository.get(cwd, submitted.job_id);
  expect(["succeeded", "cancelled", "failed"]).toContain(durable?.status);
  expect(finish).not.toHaveBeenCalled();
  expect((await executions.get(cwd, submitted.execution_id!))?.status).toBe(durable?.status);
  await state.close();
  const reopened = new SqliteStateStore({ path });
  stores.push(reopened);
  await reopened.start();
  const reopenedExecutions = new ExecutionRepository(reopened);
  const recovered = new JobCoordinator(new JobRepository(reopened), {
    resolveExecutionEnvironment: async () => ({ variables: { ...process.env } }),
  });
  coordinators.push(recovered);
  expect((await reopenedExecutions.get(cwd, submitted.execution_id!))?.status).toBe(
    durable?.status,
  );
  expect(
    (
      await recovered.submit(cwd, {
        command: [process.execPath, "-e", ""],
        idempotency_key: "durable-key",
      })
    ).job_id,
  ).toBe(submitted.job_id);
  expect(await reopenedExecutions.list(cwd)).toHaveLength(1);
}, 15_000);
