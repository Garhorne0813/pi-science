import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { registerProjectRoutes } from "./project-routes.js";
import type { MemoryService } from "../../memory/service.js";
import type { MemoryBackground } from "../../memory/background.js";

afterEach(() => vi.unstubAllEnvs());

it("validates a completed report and queues independent Science Review", async () => {
  const app = Fastify();
  const context = {
    ownerId: "owner",
    projectId: "project",
    actor: "user" as const,
    sessionId: "session",
  };
  const report = "Report and results. ".repeat(75);
  const memory = {
    context: vi.fn(async () => ({ cwd: "/workspace", context })),
    sessions: {
      messages: vi.fn(async () => [
        {
          id: "report",
          role: "assistant",
          content: [{ text: report }],
          turnStatus: "completed",
          turnId: "turn",
          timestamp: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "other",
          role: "assistant",
          content: [{ text: "Later unrelated report. ".repeat(70) }],
          turnStatus: "completed",
          turnId: "other",
        },
      ]),
    },
    executions: { list: vi.fn(async () => []) },
    command: vi.fn(async () => ({
      id: "run",
      status: "completed",
      executionIds: ["execution"],
      results: [
        {
          record: {
            id: "finding",
            title: "Check the comparison",
            body: "The reported value differs.",
          },
        },
      ],
    })),
  };
  const background = { enqueueScienceReview: vi.fn(async () => ({ id: "run", status: "queued" })) };
  registerProjectRoutes(
    app,
    memory as unknown as MemoryService,
    background as unknown as MemoryBackground,
  );
  const request = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/project-knowledge/science-review",
      payload: { cwd: "/workspace", ...payload },
    });
  try {
    vi.stubEnv("PI_SCIENCE_SCIENCE_REVIEW", "0");
    expect((await request({})).statusCode).toBe(400);
    expect((await request({ session_id: "session", trigger: "auto" })).statusCode).toBe(400);
    expect(
      (await request({ session_id: "session", trigger: "auto", turn_id: "turn" })).json().status,
    ).toBe("skipped");
    expect((await request({ session_id: "session" })).json().status).toBe("queued");
    vi.stubEnv("PI_SCIENCE_SCIENCE_REVIEW", "1");
    expect(
      (await request({ session_id: "session", trigger: "auto", turn_id: "turn" })).json().status,
    ).toBe("queued");
    expect(background.enqueueScienceReview).toHaveBeenLastCalledWith(
      context,
      "/workspace",
      { id: "report", role: "assistant", text: report.trim() },
      expect.stringContaining("no executions"),
      [],
    );
    expect((await request({ session_id: "session", turn_id: "turn" })).json().status).toBe(
      "queued",
    );
    expect(background.enqueueScienceReview).toHaveBeenLastCalledWith(
      context,
      "/workspace",
      { id: "report", role: "assistant", text: report.trim() },
      expect.any(String),
      [],
    );
    expect(memory.executions.list).toHaveBeenLastCalledWith("/workspace", {
      session_id: "session",
      operation_id: "turn",
      ended_before: "2026-01-01T00:00:00.000Z",
      limit: 20,
    });
    const previous = await app.inject({
      method: "GET",
      url: "/api/project-knowledge/science-review",
      query: { cwd: "/workspace", session_id: "session", turn_id: "turn" },
    });
    expect(previous.json()).toEqual({
      review: {
        id: "run",
        status: "completed",
        executionIds: ["execution"],
        findings: [
          { id: "finding", title: "Check the comparison", body: "The reported value differs." },
        ],
      },
    });
    expect(memory.command).toHaveBeenLastCalledWith(context, "run.scienceReview", {
      messageId: "report",
    });
    const missing = await app.inject({
      method: "GET",
      url: "/api/project-knowledge/science-review",
      query: { cwd: "/workspace", session_id: "session", turn_id: "missing" },
    });
    expect(missing.json()).toEqual({ review: null });
  } finally {
    await app.close();
  }
});

it("selects the exact message in a shared run and extracts citations beyond the excerpt", async () => {
  const app = Fastify();
  const context = {
    ownerId: "owner",
    projectId: "project",
    actor: "user" as const,
    sessionId: "session",
  };
  const report = `${"Analysis ".repeat(600)} 10.9999/late-reference`;
  const memory = {
    context: vi.fn(async () => ({ cwd: "/workspace", context })),
    sessions: {
      messages: vi.fn(async () => [
        {
          id: "first",
          role: "assistant",
          content: [{ text: report }],
          turnStatus: "completed",
          turnId: "run",
        },
        {
          id: "second",
          role: "assistant",
          content: [{ text: "Later report" }],
          turnStatus: "completed",
          turnId: "run",
        },
      ]),
    },
    executions: { list: vi.fn(async () => []) },
  };
  const background = {
    enqueueScienceReview: vi.fn(async () => ({ id: "review", status: "queued" })),
  };
  registerProjectRoutes(
    app,
    memory as unknown as MemoryService,
    background as unknown as MemoryBackground,
  );
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/project-knowledge/science-review",
      payload: {
        cwd: "/workspace",
        session_id: "session",
        turn_id: "run",
        message_id: "first",
        trigger: "manual",
      },
    });
    expect(response.statusCode).toBe(200);
    const args = background.enqueueScienceReview.mock.calls[0] as unknown as unknown[];
    expect(args[2]).toMatchObject({ id: "first" });
    expect((args[2] as { text: string }).text).not.toContain("late-reference");
    expect(args[3]).toEqual(expect.stringContaining("10.9999/late-reference"));
  } finally {
    await app.close();
  }
});
