/** End-to-end presentation check: real SSE tool/text events → folded thread →
 *  rendered conversation. Guards the PRD §40 cases (todo leakage, count, trace,
 *  snapshot recovery, live/history parity) through the same path the UI uses. */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderBlocks, renderTurn } from "./ConversationBlocks";
import { buildTurnPresentations } from "../../lib/conversation/turn-presentation";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { threadFromMessages } from "../../lib/agent-runtime/event-fold";
import { FakeEventSource, installRuntimeTestEnvironment, jsonResponse, state } from "../../lib/agent-runtime/test-helpers";
import { todoViewModel } from "../../lib/conversation/todos";
import i18n from "../../i18n";
import type { CodeRunner } from "../markdown-viewer/MarkdownViewer";
import type { HistoryMessage } from "../../lib/client/types";

const SESSION = "session-turn-it";
const codeRunner: CodeRunner = { cwd: "/workspace", sessionId: SESSION };
const planV1 = { action: "create", params: {}, nextId: 2, tasks: [{ id: 1, subject: "读 turn-presentation.ts", status: "in_progress", activeForm: "正在读取实现" }] };
const planV2 = { action: "update", params: { id: 1, status: "completed" }, nextId: 2, tasks: [{ id: 1, subject: "读 turn-presentation.ts", status: "completed" }] };

/** Narration → read → todo → narration → read → todo → bash → final answer. */
function emitTurn(): void {
  const source = FakeEventSource.instances[0];
  const emit = (type: string, payload: Record<string, unknown>) => source.emit(type, { type, sessionId: SESSION, ...payload });
  emit("operation.started", {});
  emit("message.delta", { partId: "m1", text: "我先读取 turn-presentation.ts。" });
  emit("tool.updated", { callId: "c1", tool: "read", status: "running", title: "Reading turn-presentation.ts", input: { path: "frontend/src/lib/conversation/turn-presentation.ts" }, startedAt: "2026-08-30T02:00:01.000Z" });
  emit("tool.updated", { callId: "c1", tool: "read", status: "done", title: "Reading turn-presentation.ts", output: "export function buildTurnPresentations", endedAt: "2026-08-30T02:00:02.000Z" });
  emit("tool.updated", { callId: "td1", tool: "todo", status: "running", input: { action: "create" }, startedAt: "2026-08-30T02:00:02.100Z" });
  emit("tool.updated", { callId: "td1", tool: "todo", status: "done", output: "Created #1", details: planV1, endedAt: "2026-08-30T02:00:02.200Z" });
  emit("message.delta", { partId: "m2", text: "接下来看事件折叠。" });
  emit("tool.updated", { callId: "c2", tool: "read", status: "running", title: "Reading event-fold.ts", input: { path: "frontend/src/lib/agent-runtime/event-fold.ts" }, startedAt: "2026-08-30T02:00:03.000Z" });
  emit("tool.updated", { callId: "c2", tool: "read", status: "done", title: "Reading event-fold.ts", output: "case \"tool.updated\"", endedAt: "2026-08-30T02:00:04.000Z" });
  emit("tool.updated", { callId: "td2", tool: "todo", status: "done", output: "Updated #1", details: planV2, endedAt: "2026-08-30T02:00:04.100Z" });
  emit("tool.updated", { callId: "c3", tool: "bash", status: "running", input: { command: "pnpm vitest run src/lib/conversation/turn-presentation.test.ts", description: "运行 turn 呈现层测试" }, startedAt: "2026-08-30T02:00:05.000Z" });
  emit("tool.updated", { callId: "c3", tool: "bash", status: "done", output: "7 passed", endedAt: "2026-08-30T02:00:06.000Z" });
  emit("message.delta", { partId: "m3", text: "实现符合方案：一个 turn 只有一个 Activity。" });
  emit("operation.settled", {});
}

function stubWorkspace(): void {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages")) return jsonResponse({ messages: [], next_cursor: null, has_more: false, snapshot_version: "v1" });
    if (url.includes("/state")) return jsonResponse(state(SESSION));
    if (url.startsWith("/api/sessions?")) return jsonResponse([]);
    throw new Error(`Unexpected request: ${url}`);
  }));
}

/** The history wire shape for the same turn (todo snapshot in toolResult details). */
function historyMessages(): HistoryMessage[] {
  return [
    { id: "u1", role: "user", content: [{ type: "text", text: "检查 turn 级 Activity 实现" }], timestamp: "2026-08-30T02:00:00.000Z" },
    { id: "m1", role: "assistant", content: [{ type: "text", text: "我先读取 turn-presentation.ts。" }, { type: "toolCall", id: "c1", name: "read" }], timestamp: "2026-08-30T02:00:00.000Z" },
    { id: "r1", role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "export function buildTurnPresentations" }], timestamp: "2026-08-30T02:00:02.000Z" },
    { id: "r2", role: "toolResult", toolCallId: "td1", toolName: "todo", content: [{ type: "text", text: "Created #1" }], details: planV1, timestamp: "2026-08-30T02:00:02.200Z" },
    { id: "m2", role: "assistant", content: [{ type: "text", text: "接下来看事件折叠。" }, { type: "toolCall", id: "c2", name: "read" }, { type: "toolCall", id: "c3", name: "bash" }], timestamp: "2026-08-30T02:00:03.000Z" },
    { id: "r3", role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "case tool.updated" }], timestamp: "2026-08-30T02:00:04.000Z" },
    { id: "r4", role: "toolResult", toolCallId: "c3", toolName: "bash", content: [{ type: "text", text: "7 passed" }], timestamp: "2026-08-30T02:00:06.000Z" },
    { id: "r5", role: "toolResult", toolCallId: "td2", toolName: "todo", content: [{ type: "text", text: "Updated #1" }], details: planV2, timestamp: "2026-08-30T02:00:04.100Z" },
    { id: "m3", role: "assistant", content: [{ type: "text", text: "实现符合方案：一个 turn 只有一个 Activity。" }], timestamp: "2026-08-30T02:00:07.000Z" },
  ];
}

installRuntimeTestEnvironment();

beforeAll(async () => {
  await i18n.changeLanguage("en");
});


afterEach(() => {
  cleanup();
});

describe("turn-level activity through the live event path", () => {
  it("defers review until delayed history supplies a durable assistant entry ID", async () => {
    stubWorkspace();
    await useRuntimeStore.getState().connect("/workspace", SESSION);
    const report = "A detailed report. ".repeat(80);
    let release!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return delayed;
      if (url.includes("/state")) return jsonResponse(state(SESSION));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    const source = FakeEventSource.instances[0];
    source.emit("operation.started", { type: "operation.started", sessionId: SESSION, runId: "run", turnId: "turn" });
    source.emit("message.delta", { type: "message.delta", sessionId: SESSION, runId: "run", turnId: "turn", itemId: "item", text: report, presentationRole: "final" });
    source.emit("operation.settled", { type: "operation.settled", sessionId: SESSION, runId: "run", turnId: "turn", status: "completed" });
    const view = render(<>{renderBlocks(useRuntimeStore.getState().thread.blocks, codeRunner)}</>);
    expect(screen.queryByText("Review findings")).not.toBeInTheDocument();
    release(jsonResponse({ messages: [{ id: "durable-answer", role: "assistant", content: [{ type: "text", text: report }], turnId: "run", runId: "run", turnStatus: "completed", presentationRole: "final" }], next_cursor: null, has_more: false, snapshot_version: "v1" }));
    await waitFor(() => expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({ kind: "agent", durableMessageId: "durable-answer" })));
    view.rerender(<>{renderBlocks(useRuntimeStore.getState().thread.blocks, codeRunner)}</>);
    expect(screen.getByText("Review findings")).toBeInTheDocument();
  });
  it("restores the elapsed status from the turn's user timestamp", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-24T12:00:30.000Z"));
      const thread = threadFromMessages([
        { id: "user-live", role: "user", content: [{ type: "text", text: "still running" }], timestamp: "2026-09-24T12:00:00.000Z" },
      ]);
      const [turn] = buildTurnPresentations(thread.blocks, { lastTurnLifecycle: "active" });
      render(renderTurn(turn!, codeRunner));

      expect(screen.getByText("30s")).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(screen.getByText("35s")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders one activity row, hides narration, and keeps the todo plan alive", async () => {
    stubWorkspace();
    await useRuntimeStore.getState().connect("/workspace", SESSION);
    emitTurn();

    const blocks = useRuntimeStore.getState().thread.blocks;
    render(<>{renderBlocks(blocks, codeRunner)}</>);

    // Execution tools only: 2 reads + 1 bash. Todo is plan-control. Once
    // settled, commentary and execution history are folded together; only the
    // final answer remains in the main conversation flow.
    expect(screen.queryByText("我先读取 turn-presentation.ts。")).not.toBeInTheDocument();
    expect(screen.queryByText("接下来看事件折叠。")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ })).toBeInTheDocument();
    expect(screen.queryByText("Reading turn-presentation.ts")).not.toBeInTheDocument();
    expect(screen.queryByText("Complete", { ignore: ".sr-only" })).not.toBeInTheDocument();
    expect(screen.getByText(/实现符合方案/)).toBeInTheDocument();
    // PRD case D: hiding the todo ToolCard must not break Todo state recovery.
    const viewModel = todoViewModel(blocks);
    expect(viewModel?.total).toBe(1);
    expect(viewModel?.completed).toBe(1);
    expect(viewModel?.allCompleted).toBe(true);
  });

  it("shows the running phase label while the turn is still in flight", async () => {
    stubWorkspace();
    await useRuntimeStore.getState().connect("/workspace", SESSION);
    const source = FakeEventSource.instances[0];
    source.emit("operation.started", { type: "operation.started", sessionId: SESSION });
    source.emit("message.delta", { type: "message.delta", sessionId: SESSION, partId: "m1", text: "我先读取实现。" });
    source.emit("tool.updated", { type: "tool.updated", sessionId: SESSION, callId: "c1", tool: "read", status: "running", title: "Reading turn-presentation.ts", input: { path: "a.ts" } });

    const runtime = useRuntimeStore.getState();
    render(<>{buildTurnPresentations(runtime.thread.blocks, { lastTurnLifecycle: runtime.turnLifecycle }).map((turn) => renderTurn(turn, codeRunner))}</>);
    // Narrative label, not the per-tool title: the title stays in the trace.
    expect(screen.getByText("Working")).toBeInTheDocument();
    expect(screen.getByText("我先读取实现。")).toBeInTheDocument();
    expect(screen.queryByText("Complete", { ignore: ".sr-only" })).not.toBeInTheDocument();
  });

  it("keeps todo bookkeeping out of the settled view while the plan still shows", async () => {
    stubWorkspace();
    await useRuntimeStore.getState().connect("/workspace", SESSION);
    emitTurn();
    render(<>{renderBlocks(useRuntimeStore.getState().thread.blocks, codeRunner)}</>);

    // Settled commentary is process history and starts folded; the final
    // answer remains visible outside AgentActivity.
    expect(screen.queryByText("我先读取 turn-presentation.ts。")).not.toBeInTheDocument();
    expect(screen.getByText("实现符合方案：一个 turn 只有一个 Activity。")).toBeInTheDocument();
    // Todo never leaks as a visible row or an aria-live announcement source.
    expect(screen.queryByText(/Created #1|Updated #1/)).not.toBeInTheDocument();
    const summary = screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ });
    expect(summary).toBeInTheDocument();
    fireEvent.click(summary);
    expect(screen.getByText("我先读取 turn-presentation.ts。")).toBeInTheDocument();
    expect(screen.queryByText(/Created #1|Updated #1/)).not.toBeInTheDocument();
  });
});

describe("turn-level activity through the history path", () => {
  it("rebuilds the same visible activity and todo plan after a refresh", () => {
    const thread = threadFromMessages(historyMessages());
    render(<>{renderBlocks(thread.blocks, codeRunner)}</>);

    expect(screen.queryByText("我先读取 turn-presentation.ts。")).not.toBeInTheDocument();
    expect(screen.queryByText("接下来看事件折叠。")).not.toBeInTheDocument();
    // The turn lasts from the user message (02:00:00) to the final answer
    // timestamp (02:00:07), including the time spent composing the answer.
    const summary = screen.getByRole("button", { name: /Completed · 7\.0s/ });
    expect(summary).toBeInTheDocument();
    expect(screen.queryByText("Reading file")).not.toBeInTheDocument();
    expect(screen.queryByText("Complete", { ignore: ".sr-only" })).not.toBeInTheDocument();
    expect(screen.getByText(/实现符合方案/)).toBeInTheDocument();
    fireEvent.click(summary);
    expect(screen.getByText("我先读取 turn-presentation.ts。")).toBeInTheDocument();
    expect(screen.getByText("接下来看事件折叠。")).toBeInTheDocument();
    expect(todoViewModel(thread.blocks)?.allCompleted).toBe(true);
  });

  it("shows the total duration for a completed history turn with no activity blocks", () => {
    const thread = threadFromMessages([
      { id: "plain-user", role: "user", content: [{ type: "text", text: "Hello" }], timestamp: "2026-09-08T00:00:00.000Z" },
      { id: "plain-answer", role: "assistant", content: [{ type: "text", text: "Hi there." }], timestamp: "2026-09-08T00:00:05.300Z" },
    ]);
    const [turn] = buildTurnPresentations(thread.blocks);
    expect(turn?.activityBlocks).toHaveLength(0);
    expect(turn?.finalAgent).not.toBeNull();

    render(<>{renderBlocks(thread.blocks, codeRunner)}</>);

    expect(screen.getByText("Completed · 5.3s")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Completed. Total turn duration: 5.3s" })).toBeInTheDocument();
  });
});

describe("activity over time (PRD v1.2 §26/§28)", () => {
  it("streams provisional text, keeps one phase row, and confirms the answer at operation.settled", async () => {
    stubWorkspace();
    await useRuntimeStore.getState().connect("/workspace", SESSION);
    vi.useFakeTimers();
    try {
      const source = FakeEventSource.instances[0];
      const emit = (type: string, payload: Record<string, unknown>) => source.emit(type, { type, sessionId: SESSION, ...payload });
      const view = () => {
        const state = useRuntimeStore.getState();
        return <>{buildTurnPresentations(state.thread.blocks, { lastTurnLifecycle: state.turnLifecycle }).map((turn) => renderTurn(turn, codeRunner))}</>;
      };
      const { rerender } = render(view());

      emit("operation.started", {});
      emit("message.delta", { partId: "m1", text: "我先检查一下。" });
      rerender(view());
      // Prose streams immediately, then joins the open process when a tool arrives.
      expect(screen.getByText("我先检查一下。")).toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.queryByText("Reviewing the implementation")).not.toBeInTheDocument(); // phase copy is unified into the process label

      emit("tool.updated", { callId: "r1", tool: "read", status: "running", input: { path: "a.ts" } });
      rerender(view());
      expect(screen.getByText("Working")).toBeInTheDocument();
      expect(screen.getByText("我先检查一下。")).toBeInTheDocument();
      // Narration stays visible inside the live stream.
      expect(screen.getByLabelText("Execution trace")).toHaveTextContent("我先检查一下。");

      emit("tool.updated", { callId: "r1", tool: "read", status: "done" });
      emit("tool.updated", { callId: "r2", tool: "grep", status: "running", input: { pattern: "x" } });
      rerender(view());
      // More micro ops inside the same burst: no visible transition at all.
      expect(screen.getByText("Working")).toBeInTheDocument();

      emit("tool.updated", { callId: "r2", tool: "grep", status: "done" });
      emit("tool.updated", { callId: "e1", tool: "edit", status: "running", input: { path: "b.ts" } });
      rerender(view());
      expect(screen.getByText("Working")).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(900); });
      expect(screen.getByText("Working")).toBeInTheDocument();

      emit("tool.updated", { callId: "e1", tool: "edit", status: "done" });
      emit("tool.updated", { callId: "b1", tool: "bash", status: "running", input: { command: "pnpm vitest run", description: "运行测试" } });
      rerender(view());
      expect(screen.getByText("Working")).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(900); });
      expect(screen.getByText("Working")).toBeInTheDocument();

      emit("tool.updated", { callId: "b1", tool: "bash", status: "done" });
      emit("message.delta", { partId: "m2", text: "这是最终回答。" });
      rerender(view());
      // The final answer is visible while its text is still streaming.
      expect(screen.getByText("这是最终回答。")).toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByText("Working")).toBeInTheDocument();

      emit("operation.settled", {});
      rerender(view());
      expect(screen.getByText("这是最终回答。")).toBeInTheDocument();
      // The turn is now terminal: commentary/tools collapse into the process
      // row while the final answer remains in the main conversation flow.
      expect(screen.queryByText("我先检查一下。")).not.toBeInTheDocument();
      expect(screen.queryByText("运行测试")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Execution trace")).not.toBeInTheDocument();
      expect(screen.getAllByText("这是最终回答。")).toHaveLength(1);
      const summary = screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ });
      fireEvent.click(summary);
      expect(screen.getByText("我先检查一下。")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
