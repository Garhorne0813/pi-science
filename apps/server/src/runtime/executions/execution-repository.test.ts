import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExecutionRepository,
  executionIdFor,
  WORKSPACE_FILE_MUTATION_PRODUCER,
} from "./execution-repository.js";
import { InMemorySqliteStateStore, SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { subscribeExecutionEvents } from "./execution-events.js";

import { recordWorkspaceMutation } from "../artifacts/execution-output-evidence.js";

const workspaces: string[] = [];
const stores: InMemorySqliteStateStore[] = [];

async function sqliteRepository() {
  const store = new InMemorySqliteStateStore();
  stores.push(store);
  await store.start();
  return new ExecutionRepository(store);
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(workspaces.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "pi-science-executions-"));
  workspaces.push(path);
  return path;
}

describe("ExecutionRepository", () => {
  it("recovers only expired foreground waits whose results were not handled", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const deadline = Date.now() - 10_000;
    const start = async (until: number, ended?: number) => {
      const record = await repository.start(cwd, {
        kind: "tool",
        surface: "pi",
        producer: "background-notebook",
        correlation: { session_id: "session" },
        request: { tool: "notebook_run", background: true, foreground_wait_until: until },
      });
      if (ended !== undefined)
        await repository.finish(cwd, record.execution_id, {
          status: "succeeded",
          producer: record.producer,
          ended_at: new Date(ended).toISOString(),
        });
      return record.execution_id;
    };
    const running = await start(deadline);
    const finished = await start(deadline, deadline + 1);
    await start(deadline, deadline - 1);
    const foreground = await start(Date.now() + 60_000);
    await repository.acknowledgeBackgroundNotification(cwd, "session", foreground);
    await repository.acknowledgeBackgroundNotification(cwd, "other-session", finished);
    const pending = async () =>
      (await repository.pendingBackgroundNotifications(cwd, "session")).map(
        (record) => record.execution_id,
      );
    expect(new Set(await pending())).toEqual(new Set([running, finished]));
    await repository.acknowledgeBackgroundNotification(cwd, "session", finished);
    expect(await pending()).toEqual([running]);
    expect((await repository.get(cwd, foreground))?.request.completion_notification).toBe(
      "handled",
    );
  }, 15_000);

  it("treats an old queued cell as overlapping while its gateway is alive", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const record = await repository.start(cwd, {
      kind: "kernel_cell",
      surface: "python",
      producer: "node-kernel-gateway",
      created_at: "2020-01-01T00:00:00.000Z",
      runtime: { gateway_owner: { pid: process.pid } },
    });
    const since = "2020-01-02T00:00:00.000Z";
    expect(await repository.hasOverlappingFileExecution(cwd, "other", since)).toBe(true);
    await repository.finish(cwd, record.execution_id, {
      status: "succeeded",
      producer: "node-kernel-gateway",
      ended_at: "2020-01-01T23:59:59.000Z",
    });
    expect(await repository.hasOverlappingFileExecution(cwd, "other", since)).toBe(false);
  });

  it("uses file mutation evidence for overlap without exposing it to execution consumers", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const producer = WORKSPACE_FILE_MUTATION_PRODUCER;
    const received: string[] = [];
    const unsubscribe = subscribeExecutionEvents(cwd, (event) => received.push(event.event_type));
    try {
      const record = await repository.start(cwd, {
        kind: "tool",
        surface: "local",
        producer,
        correlation: { session_id: "session", operation_id: "writer" },
        runtime: { file_owner: { pid: process.pid } },
      });
      const since = record.started_at!;
      expect(await repository.hasOverlappingFileExecution(cwd, "other", since)).toBe(true);
      expect(await repository.hasOverlappingFileExecution(cwd, "other", since, "writer")).toBe(
        false,
      );
      await repository.finish(cwd, record.execution_id, { status: "succeeded", producer });
      expect(await repository.hasOverlappingFileExecution(cwd, "other", since)).toBe(true);
      expect(await repository.get(cwd, record.execution_id)).toBeNull();
      expect(await repository.query(cwd, { session_id: "session" })).toMatchObject({
        executions: [],
        total: 0,
        filtered_total: 0,
        status_counts: {},
      });
      expect(received).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it("reconciles failed mutation settlement while its worker remains alive", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const finish = vi.spyOn(repository, "finish").mockRejectedValueOnce(new Error("SQLite busy"));
    try {
      const since = new Date().toISOString();
      await expect(
        recordWorkspaceMutation(repository, cwd, "write", { operation_id: "writer" }, async () => {
          await writeFile(join(cwd, "report.csv"), "value\n1\n");
          return "written";
        }),
      ).resolves.toBe("written");
      expect(finish).toHaveBeenCalledTimes(2);
      expect(finish.mock.calls[0]?.[2]).toEqual(finish.mock.calls[1]?.[2]);
      expect(await repository.hasOverlappingFileExecution(cwd, "old", since)).toBe(true);
      const endedAt = Date.parse(finish.mock.calls[0]![2].ended_at!);
      const nextBaseline = new Date(endedAt + 1).toISOString();
      expect(await repository.hasOverlappingFileExecution(cwd, "next", nextBaseline)).toBe(false);
    } finally {
      warn.mockRestore();
      finish.mockRestore();
    }
  });

  it("stores non-Job executions in SQLite when the application state store is enabled", async () => {
    const cwd = await workspace();
    const state = new InMemorySqliteStateStore();
    await state.start();
    try {
      const repository = new ExecutionRepository(state);
      await repository.start(cwd, {
        execution_id: "exec-sqlite-tool",
        kind: "tool",
        surface: "pi",
        producer: "test",
        correlation: { session_id: "session-sqlite" },
      });
      await repository.finish(cwd, "exec-sqlite-tool", {
        status: "succeeded",
        producer: "test",
        result: { output_preview: "stored" },
      });
      expect(await new ExecutionRepository(state).get(cwd, "exec-sqlite-tool")).toMatchObject({
        status: "succeeded",
        correlation: { session_id: "session-sqlite" },
        result: { output_preview: "stored" },
      });
    } finally {
      await state.close();
    }
  });

  it("uses the same SQLite records and notifications through workspace aliases", async () => {
    const cwd = await workspace();
    const alias = join(await workspace(), "alias");
    await symlink(cwd, alias, "junction");
    const repository = await sqliteRepository();
    const received: string[] = [];
    const unsubscribe = subscribeExecutionEvents(cwd, (event) => received.push(event.event_type));
    try {
      const record = await repository.start(alias, {
        kind: "tool",
        surface: "pi",
        producer: "test",
      });
      await repository.finish(cwd, record.execution_id, { status: "succeeded", producer: "test" });
      await repository.start(alias, {
        execution_id: "aliased-run",
        kind: "tool",
        surface: "pi",
        producer: "test",
      });
      expect(await repository.get(alias, record.execution_id)).toMatchObject({
        status: "succeeded",
      });
      expect(
        (await repository.query(cwd)).executions.map((row) => row.execution_id).sort(),
      ).toEqual([record.execution_id, "aliased-run"].sort());
      expect(received).toEqual(["execution.started", "execution.completed", "execution.started"]);
    } finally {
      unsubscribe();
    }
  });

  it("paginates SQLite records while returning the full session summary", async () => {
    const cwd = await workspace();
    const state = new InMemorySqliteStateStore();
    await state.start();
    try {
      const repository = new ExecutionRepository(state);
      const created_at = "2026-01-01T00:00:00.000Z";
      for (const [id, session] of [
        ["b", "s1"],
        ["a", "s1"],
        ["other", "s2"],
      ]) {
        await repository.start(cwd, {
          execution_id: id,
          kind: "tool",
          surface: "pi",
          producer: "test",
          created_at,
          correlation: { session_id: session },
        });
      }
      await repository.finish(cwd, "a", {
        status: "succeeded",
        producer: "test",
        ended_at: "2026-01-01T00:00:00.123Z",
      });
      expect(await repository.query(cwd, { session_id: "s1", limit: 1 })).toMatchObject({
        executions: [{ execution_id: "a" }],
        total: 2,
        filtered_total: 2,
        status_counts: { running: 1, succeeded: 1 },
      });
      expect(
        await repository.query(cwd, { session_id: "s1", search: "running", offset: 1 }),
      ).toMatchObject({
        executions: [],
        total: 2,
        filtered_total: 1,
        status_counts: { running: 1, succeeded: 1 },
      });
      expect(await repository.query(cwd, { session_id: "missing" })).toMatchObject({
        executions: [],
        total: 0,
        filtered_total: 0,
        status_counts: {},
      });
    } finally {
      await state.close();
    }
  });

  it("combines Unicode search and errors before pagination without changing scope counts", async () => {
    const cwd = await workspace();
    const sqlite = await sqliteRepository();
    for (const [id, session, status] of [
      ["b", "s1", "interrupted"],
      ["a", "s1", "timed_out"],
      ["other-session", "s2", "failed"],
      ["cancelled", "s1", "cancelled"],
    ] as const) {
      await sqlite.start(cwd, {
        execution_id: id,
        kind: "tool",
        surface: "pi",
        producer: "test",
        created_at: "2026-01-01T09:00:00.000Z",
        correlation: { session_id: session },
      });
      await sqlite.finish(cwd, id, {
        status,
        producer: "test",
        result: { output_preview: "ÜBER 中文" },
      });
    }
    const filters = { session_id: "s1", only_errors: true, search: "über 中文", limit: 1 };
    expect(await sqlite.query(cwd, filters)).toMatchObject({
      executions: [{ execution_id: "a" }],
      total: 3,
      filtered_total: 2,
      status_counts: { interrupted: 1, timed_out: 1, cancelled: 1 },
    });
    expect(await sqlite.query(cwd, { ...filters, offset: 1 })).toMatchObject({
      executions: [{ execution_id: "b" }],
      filtered_total: 2,
    });
  });

  it("reduces a lifecycle into one queryable execution", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const started = await repository.start(cwd, {
      execution_id: "exec-test",
      kind: "job",
      surface: "local",
      producer: "test",
      correlation: { job_id: "job-1", session_id: "session-1" },
      request: { command: ["python", "analysis.py"] },
    });
    expect(started.status).toBe("running");

    const finished = await repository.finish(cwd, started.execution_id, {
      status: "succeeded",
      producer: "test",
      result: { exit_code: 0, stdout_preview: "done" },
      files: { written: [{ path: "results/out.csv", detection: "snapshot" }] },
    });
    expect(finished).toMatchObject({
      execution_id: "exec-test",
      status: "succeeded",
      correlation: { job_id: "job-1", session_id: "session-1" },
      result: { exit_code: 0, stdout_preview: "done" },
    });
    expect(finished?.files.written).toEqual([{ path: "results/out.csv", detection: "snapshot" }]);
    await expect(repository.list(cwd, { session_id: "session-1" })).resolves.toHaveLength(1);
  });

  it.each(["succeeded", "failed", "cancelled", "timed_out", "lost"] as const)(
    "reads retired sandbox_run %s evidence without an executor or replay",
    async (status) => {
      const cwd = await workspace();
      const repository = await sqliteRepository();
      const execution_id = executionIdFor(
        "sandbox_run",
        "historical-session",
        "historical-operation",
        "historical-call",
      );
      const request = {
        candidate_id: "candidate-001",
        research_id: "study-1",
        code: "print('historical')",
        code_sha256: "historical-code-digest",
        timeout_seconds: 60,
      };
      const result = {
        execution_id,
        status,
        stdout: "historical output\n",
        stderr: "historical diagnostic",
        artifact_refs: [{ artifact_id: "historical-artifact", version: 2, relation: "output" }],
      };
      await repository.start(cwd, {
        execution_id,
        kind: "tool",
        surface: "python",
        producer: "sandbox_run",
        request,
      });
      await repository.finish(cwd, execution_id, {
        status,
        producer: "sandbox_run",
        result,
        artifacts: [{ artifact_id: "historical-artifact", version: 2, relation: "output" }],
      });
      expect(await repository.get(cwd, execution_id)).toMatchObject({
        producer: "sandbox_run",
        status,
        request,
        result,
        artifacts: [{ artifact_id: "historical-artifact", version: 2, relation: "output" }],
      });
      expect(await repository.list(cwd)).toHaveLength(1);
    },
  );

  it("is idempotent for duplicate starts and terminal updates", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const input = {
      execution_id: "exec-idempotent",
      kind: "tool" as const,
      surface: "pi" as const,
      producer: "test",
    };
    await repository.start(cwd, input);
    await repository.start(cwd, input);
    await repository.finish(cwd, input.execution_id, {
      status: "failed",
      producer: "test",
      result: { error: "first" },
    });
    await repository.finish(cwd, input.execution_id, { status: "succeeded", producer: "test" });
    expect((await repository.get(cwd, input.execution_id))?.status).toBe("failed");
  });

  it("keeps the first terminal result across SQLite connections", async () => {
    const cwd = await workspace();
    const path = join(cwd, "state.sqlite");
    const firstStore = new SqliteStateStore({ path });
    const secondStore = new SqliteStateStore({ path });
    try {
      await firstStore.start();
      await secondStore.start();
      const first = new ExecutionRepository(firstStore);
      const second = new ExecutionRepository(secondStore);
      const { execution_id } = await first.start(cwd, {
        kind: "tool",
        surface: "pi",
        producer: "test",
      });
      const [left, right] = await Promise.all([
        first.finish(cwd, execution_id, { status: "succeeded", producer: "one" }),
        second.finish(cwd, execution_id, { status: "failed", producer: "two" }),
      ]);
      expect(left?.status).toMatch(/^(succeeded|failed)$/);
      expect(right).toEqual(left);
      expect(await first.get(cwd, execution_id)).toEqual(left);
    } finally {
      await Promise.all([firstStore.close(), secondStore.close()]);
    }
  });

  it("derives stable ids from source identities", () => {
    expect(executionIdFor("tool", "session", "call")).toBe(
      executionIdFor("tool", "session", "call"),
    );
    expect(executionIdFor("tool", "session", "call")).not.toBe(
      executionIdFor("tool", "session", "other"),
    );
  });

  it("notifies workspace subscribers only after a new event is persisted", async () => {
    const cwd = await workspace();
    const repository = await sqliteRepository();
    const received: string[] = [];
    const unsubscribe = subscribeExecutionEvents(cwd, (event) => received.push(event.event_type));

    const input = {
      execution_id: "exec-live",
      kind: "tool" as const,
      surface: "pi" as const,
      producer: "test",
    };
    await repository.start(cwd, input);
    await repository.start(cwd, input);
    await repository.finish(cwd, input.execution_id, { status: "succeeded", producer: "test" });
    await repository.finish(cwd, input.execution_id, {
      status: "failed",
      producer: "test",
      result: { error: "admission failed", stderr_preview: "old error" },
    });

    expect(received).toEqual(["execution.started", "execution.completed"]);
    unsubscribe();
  });
});

it("lets only the authoritative job repair an earlier terminal projection", async () => {
  const cwd = await workspace();
  const repository = await sqliteRepository();
  const input = {
    execution_id: "job-repair",
    kind: "job" as const,
    surface: "local" as const,
    producer: "test",
    correlation: { job_id: "job-authority" },
  };
  await repository.start(cwd, input);
  await repository.finish(cwd, input.execution_id, {
    status: "failed",
    producer: "test",
    result: { error: "admission failed", stderr_preview: "old error" },
  });
  expect(
    (
      await repository.finish(cwd, input.execution_id, {
        status: "succeeded",
        producer: "test",
        authoritative_job_id: "wrong-job",
      })
    )?.status,
  ).toBe("failed");
  expect(
    (
      await repository.finish(cwd, input.execution_id, {
        status: "succeeded",
        producer: "test",
        authoritative_job_id: "job-authority",
        result: { exit_code: 0, stdout_preview: "done" },
      })
    )?.status,
  ).toBe("succeeded");
  await repository.finish(cwd, input.execution_id, {
    status: "succeeded",
    producer: "test",
    authoritative_job_id: "job-authority",
  });
  expect((await repository.get(cwd, input.execution_id))?.result).toEqual({
    exit_code: 0,
    stdout_preview: "done",
  });
});
