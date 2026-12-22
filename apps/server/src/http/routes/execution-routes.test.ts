import Fastify from "fastify";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ExecutionRepository,
  executionRecordFromStart,
} from "../../runtime/executions/execution-repository.js";
import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import { registerExecutionRoutes } from "./execution-routes.js";

const workspaces: string[] = [];
let store: InMemorySqliteStateStore;
let executionRepository: ExecutionRepository;

beforeEach(async () => {
  store = new InMemorySqliteStateStore();
  await store.start();
  executionRepository = new ExecutionRepository(store);
});

afterEach(async () => {
  await store.close();
  await Promise.all(workspaces.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "pi-science-execution-routes-"));
  workspaces.push(path);
  await mkdir(join(path, ".pi-science"), { recursive: true });
  return path;
}

describe("execution routes", () => {
  it("lists, filters, reads, and exposes logs for executions", async () => {
    const cwd = await workspace();
    await executionRepository.start(cwd, {
      execution_id: "exec-route",
      kind: "tool",
      surface: "pi",
      producer: "test",
      correlation: { session_id: "session-route", tool_call_id: "call-route" },
      request: { tool: "read" },
    });
    await executionRepository.finish(cwd, "exec-route", {
      status: "succeeded",
      producer: "test",
      result: { stdout_preview: "output", stderr_preview: "diagnostic" },
    });

    const app = Fastify();
    registerExecutionRoutes(app, undefined, executionRepository);
    const list = await app.inject({
      method: "GET",
      url: `/api/executions?cwd=${encodeURIComponent(cwd)}&session_id=session-route`,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().executions).toEqual([
      expect.objectContaining({ execution_id: "exec-route", status: "succeeded" }),
    ]);

    const detail = await app.inject({
      method: "GET",
      url: `/api/executions/exec-route?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(detail.json()).toMatchObject({ correlation: { tool_call_id: "call-route" } });
    const logs = await app.inject({
      method: "GET",
      url: `/api/executions/exec-route/logs?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(logs.json()).toMatchObject({
      stdout: "output",
      stderr: "diagnostic",
      source: "preview",
      complete: false,
    });
  });

  it("uses the job store for the best available execution log", async () => {
    const cwd = await workspace();
    await executionRepository.start(cwd, {
      execution_id: "exec-job-route",
      kind: "job",
      surface: "local",
      producer: "test",
      correlation: { job_id: "job_1234567890abcdef" },
    });
    const app = Fastify();
    registerExecutionRoutes(
      app,
      {
        logs: async () => ({
          job_id: "job_1234567890abcdef",
          stdout: "complete output",
          stderr: "",
          stdout_truncated: false,
          stderr_truncated: false,
        }),
      },
      executionRepository,
    );

    const response = await app.inject({
      method: "GET",
      url: `/api/executions/exec-job-route/logs?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.json()).toMatchObject({
      stdout: "complete output",
      source: "job",
      complete: true,
    });
  });

  it("lists managed tasks for a conversation and detaches only managed executions", async () => {
    const cwd = await workspace();
    const foreground_wait_until = Date.now() + 30_000;
    for (const [id, sessionId, background] of [
      ["managed", "A", true],
      ["direct", "A", false],
      ["elsewhere", "B", true],
    ] as const) {
      await executionRepository.start(cwd, {
        execution_id: id,
        kind: "tool",
        surface: "pi",
        producer: "test",
        correlation: { session_id: sessionId },
        request: { tool: "notebook_run", background, foreground_wait_until },
      });
    }
    const app = Fastify();
    registerExecutionRoutes(app, undefined, executionRepository);
    try {
      const query = `cwd=${encodeURIComponent(cwd)}`;
      const list = await app.inject(`/api/executions?${query}&session_id=A&background=true`);
      expect(list.json()).toMatchObject({
        executions: [{ execution_id: "managed" }],
        total: 1,
        status_counts: { running: 1 },
      });
      const detach = (id: string) =>
        app.inject({ method: "POST", url: `/api/executions/${id}/detach?${query}` });
      expect((await detach("managed")).json()).toMatchObject({
        execution_id: "managed",
        status: "running",
        request: { foreground_wait_until: 0 },
      });
      expect((await detach("direct")).statusCode).toBe(404);
      expect(await executionRepository.get(cwd, "elsewhere")).toMatchObject({
        request: { foreground_wait_until },
      });
    } finally {
      await app.close();
    }
  });

  it("rejects invalid filters and unknown executions", async () => {
    const cwd = await workspace();
    const app = Fastify();
    registerExecutionRoutes(app, undefined, executionRepository);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/executions?cwd=${encodeURIComponent(cwd)}&session_id=A&only_errors=nope`,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/executions/missing?cwd=${encodeURIComponent(cwd)}`,
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe("execution history and previews", () => {
  it("paginates beyond 100 records, searches all history, and strictly isolates sessions", async () => {
    const cwd = await workspace();
    for (let index = 0; index <= 126; index++) {
      const id = `exec-${index}`;
      await executionRepository.start(cwd, {
        execution_id: id,
        kind: "tool",
        surface: "pi",
        producer: "test",
        created_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        correlation: index === 126 ? {} : { session_id: index === 125 ? "B" : "A" },
        request: { tool: index < 3 ? "older-needle" : "read" },
      });
      if (index < 3) {
        await executionRepository.finish(cwd, id, {
          status: (["failed", "lost", "cancelled"] as const)[index]!,
          producer: "test",
        });
      }
    }
    const app = Fastify();
    registerExecutionRoutes(app, undefined, executionRepository);
    const inject = (query: string) =>
      app.inject(`/api/executions?cwd=${encodeURIComponent(cwd)}${query}`);
    const get = async (query: string) => (await inject(`&session_id=A&${query}`)).json();
    expect((await inject("")).statusCode).toBe(400);
    expect(await get("limit=1")).toMatchObject({
      executions: [{ execution_id: "exec-124" }],
      total: 125,
      filtered_total: 125,
      status_counts: { running: 122, failed: 1, lost: 1, cancelled: 1 },
      limit: 1,
      offset: 0,
    });
    const older = await get("limit=100&offset=100");
    expect(older.executions).toHaveLength(25);
    expect(older.executions.at(-1).execution_id).toBe("exec-0");
    expect(await get("search=older-needle&limit=1")).toMatchObject({
      total: 125,
      filtered_total: 3,
      executions: [{ execution_id: "exec-2", status: "cancelled" }],
    });
    expect(await get("search=older-needle&only_errors=true&limit=1&offset=1")).toMatchObject({
      total: 125,
      filtered_total: 2,
      executions: [{ execution_id: "exec-0", status: "failed" }],
    });
    expect(await get("only_errors=true&limit=2")).toMatchObject({
      executions: [
        { execution_id: "exec-1", status: "lost" },
        { execution_id: "exec-0", status: "failed" },
      ],
      filtered_total: 2,
    });
    expect((await inject("&session_id=B")).json()).toMatchObject({
      total: 1,
      executions: [{ execution_id: "exec-125" }],
    });
    expect((await inject("&session_id=empty")).json()).toMatchObject({ total: 0, executions: [] });
    const unassociated = await app.inject(
      `/api/executions/exec-126?cwd=${encodeURIComponent(cwd)}`,
    );
    expect(unassociated.json()).toMatchObject({ execution_id: "exec-126", correlation: {} });
    await app.close();
  });

  it("returns tool output alongside stdout, stderr, and errors without claiming completeness", async () => {
    const cwd = await workspace();
    await executionRepository.start(cwd, {
      execution_id: "preview",
      kind: "tool",
      surface: "pi",
      producer: "test",
    });
    await executionRepository.finish(cwd, "preview", {
      status: "failed",
      producer: "test",
      result: {
        output_preview: "tool result",
        stdout_preview: "stdout",
        stderr_preview: "stderr",
        error: "reason",
      },
    });
    const app = Fastify();
    registerExecutionRoutes(app, undefined, executionRepository);
    const response = await app.inject(
      `/api/executions/preview/logs?cwd=${encodeURIComponent(cwd)}`,
    );
    expect(response.json()).toMatchObject({
      stdout: "stdout\ntool result",
      stderr: "stderr\nreason",
      source: "preview",
      complete: false,
    });
    await app.close();
  });

  it.each([
    "limit=nope",
    "limit=0",
    "limit=1001",
    "offset=-1",
    "offset=0.5",
    "only_errors=invalid",
  ])("rejects malformed query %s", async (query) => {
    const cwd = await workspace();
    const app = Fastify();
    registerExecutionRoutes(app, undefined, executionRepository);
    expect(
      (await app.inject(`/api/executions?cwd=${encodeURIComponent(cwd)}&session_id=A&${query}`))
        .statusCode,
    ).toBe(400);
    await app.close();
  });
});

it.each(["search=stale-job&limit=1", "limit=1&offset=1", "search=stale-job&prior=failed"])(
  "lists reconciled projections after background recovery: %s",
  async (query) => {
    const cwd = await workspace();
    const { JobCoordinator } = await import("../../runtime/jobs/job-coordinator.js");
    const { writeJsonAtomic } = await import("../../storage/persistence.js");
    const id = "job_1234567890abcdef";
    await executionRepository.start(cwd, {
      execution_id: "stale-job",
      kind: "job",
      surface: "local",
      producer: "test",
      created_at: "2026-01-01T00:00:00Z",
      correlation: { job_id: id, session_id: "A" },
    });
    if (query.includes("prior=failed"))
      await executionRepository.finish(cwd, "stale-job", {
        status: "failed",
        producer: "test",
        result: { error: "admission failed" },
      });
    await writeJsonAtomic(join(cwd, ".pi-science", "jobs", `${id}.json`), {
      job_id: id,
      execution_id: "stale-job",
      cwd,
      command: ["node"],
      surface: "local",
      status: "succeeded",
      created_at: "2026-01-01T00:00:00Z",
      ended_at: "2026-01-01T00:00:01Z",
      stdout: "done",
      stderr: "",
      artifact_ids: [],
      environment: {},
      requirement: {},
    });
    await executionRepository.start(cwd, {
      execution_id: "newer",
      kind: "tool",
      surface: "pi",
      producer: "test",
      created_at: "2026-02-01T00:00:00Z",
      correlation: { session_id: "A" },
    });
    const jobs = new JobCoordinator(undefined, {}, executionRepository);
    const app = Fastify();
    registerExecutionRoutes(app, jobs, executionRepository);
    try {
      // A plain list must not scan Jobs to repair this stale projection.
      const stale = await app.inject(
        `/api/executions?cwd=${encodeURIComponent(cwd)}&session_id=A&search=stale-job`,
      );
      expect(stale.json().executions[0].status).toBe(
        query.includes("prior=failed") ? "failed" : "running",
      );
      await jobs.startReconciliation(async () => [cwd]);
      const response = await app.inject(
        `/api/executions?cwd=${encodeURIComponent(cwd)}&session_id=A&${query}`,
      );
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        executions: [{ execution_id: "stale-job", status: "succeeded" }],
      });
      expect(response.json().executions[0].result.error).toBeUndefined();
    } finally {
      await app.close();
      await jobs.shutdown();
    }
  },
);

it.each(["search=tool&limit=20", "only_errors=true&limit=20", "limit=20&offset=100"])(
  "does not read historical Jobs for a large list: %s",
  async (queryString) => {
    const cwd = await workspace();
    const repository = executionRepository;
    const template = executionRecordFromStart(cwd, "template", {
      kind: "tool",
      surface: "local",
      producer: "test",
      created_at: new Date(0).toISOString(),
    });
    // Seed the query fixture in SQLite. Legacy replay has its own coverage above.
    await store.run(
      `WITH RECURSIVE ids(n) AS (VALUES (0) UNION ALL SELECT n + 1 FROM ids WHERE n < 21999)
       INSERT INTO execution_records (execution_id, workspace_path, record_json, created_at, updated_at)
       SELECT 'exec-' || n, ?1, json_set(?2,
         '$.execution_id', 'exec-' || n,
         '$.kind', CASE WHEN n < 20000 THEN 'job' ELSE 'tool' END,
         '$.correlation', json(CASE WHEN n < 20000 THEN json_object('session_id', 'A', 'job_id', 'job-' || n) ELSE json_object('session_id', 'A') END)
       ), 0, 0 FROM ids`,
      [template.workspace_id, JSON.stringify(template)],
    );
    const query = vi.spyOn(repository, "query");
    // Any Job read would introduce request cost proportional to historical Jobs.
    const get = vi.fn(async () => {
      throw new Error("List must not read Jobs");
    });
    const app = Fastify();
    registerExecutionRoutes(app, { logs: async () => null, get }, repository);
    try {
      const response = await app.inject(
        `/api/executions?cwd=${encodeURIComponent(cwd)}&session_id=A&${queryString}`,
      );
      expect(response.statusCode).toBe(200);
      expect(response.json().executions).toHaveLength(
        queryString.includes("only_errors=true") ? 0 : 20,
      );
      expect(query).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);
