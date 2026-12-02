import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "../../i18n";
import type { ActivityBlock } from "./AgentActivity";
import type { ToolCallBlock } from "../../types/thread";
import { AgentActivity } from "./AgentActivity";
import { executionActivities, executionOperationCount } from "../../lib/conversation/activity-policy";
import { defaultProgressAppearance, normalizeToolProgress, type ToolProgressV1 } from "@pi-science/contracts";
import { emptyThread, foldEvent } from "../../lib/agent-runtime/event-fold";
import { setProgressAppearance } from "../progress/progress-settings-store";
import { activityRendererRegistry } from "./activity-renderers/registry";

const tool = (id: string, name: string, status: ToolCallBlock["status"] = "done", input?: Record<string, unknown>): ToolCallBlock => ({ kind: "tool", id, callId: `${id}-call`, tool: name, status, input, output: "output" });
const startedLongAgo = () => new Date(Date.now() - 1_000).toISOString();
function measuredProgress(fields: Record<string, unknown>): ToolProgressV1 {
  const progress = normalizeToolProgress({ version: 1, scopeId: "cells", scopeLabel: "Indexing files", totalKind: "fixed", ...fields });
  if (!progress) throw new Error("test progress did not normalize");
  return progress;
}
beforeAll(async () => { await i18n.changeLanguage("en"); });
beforeEach(() => { setProgressAppearance(defaultProgressAppearance); });

describe("AgentActivity data filters", () => {
  it("does not count todo", () => { expect(executionOperationCount([tool("a", "todo"), tool("b", "todo")])).toBe(0); });
  it("counts a retried call once while preserving its status history", () => {
    const first = tool("a", "bash", "error");
    const retry = { ...first, status: "done" as const, statusHistory: ["error" as const, "done" as const] };
    expect(executionOperationCount([first, retry])).toBe(1);
  });
  it("keeps todo out of trace", () => { expect(executionActivities([tool("read", "read"), tool("todo", "todo"), tool("search", "grep")]).map((block) => block.id)).toEqual(["read", "search"]); });
});

describe("completed turn duration", () => {
  const toolWindow = (startedAt: string, endedAt: string): ToolCallBlock => ({ ...tool("read", "read"), startedAt, endedAt });

  it("uses the user-to-final-answer wall time instead of the tool write window", () => {
    render(<AgentActivity
      blocks={[toolWindow("2026-09-08T00:00:00.000Z", "2026-09-08T00:00:00.007Z")]}
      lifecycle="settled"
      hasFinalAnswer
      turnStartedAt="2026-09-08T00:00:00.000Z"
      turnEndedAt="2026-09-08T00:00:05.300Z"
    />);

    const summary = screen.getByRole("button", { name: /Completed · 5\.3s\. Total turn duration: 5\.3s/ });
    // C16: a quiet completion shows the duration; the state word lives in the
    // accessible name so screen readers still hear "Completed".
    expect(summary).toHaveTextContent("5.3s");
    expect(summary).not.toHaveTextContent("Completed");
  });

  it("reports a whole turn that finished in under 100 ms as less than 0.1 seconds", () => {
    render(<AgentActivity
      blocks={[toolWindow("2026-09-08T00:00:00.000Z", "2026-09-08T00:00:00.007Z")]}
      lifecycle="settled"
      hasFinalAnswer
      turnStartedAt="2026-09-08T00:00:00.000Z"
      turnEndedAt="2026-09-08T00:00:00.007Z"
    />);

    expect(screen.getByRole("button", { name: /Total turn duration: <0\.1s/ })).toHaveTextContent("<0.1s");
  });

  it("labels the whole-turn duration in Simplified Chinese", async () => {
    await i18n.changeLanguage("zh-Hans");
    try {
      render(<AgentActivity
        blocks={[toolWindow("2026-09-08T00:00:00.000Z", "2026-09-08T00:00:00.007Z")]}
        lifecycle="settled"
        hasFinalAnswer
        turnStartedAt="2026-09-08T00:00:00.000Z"
        turnEndedAt="2026-09-08T00:00:05.300Z"
      />);

      expect(screen.getByRole("button", { name: /本轮总耗时：5\.3s/ })).toHaveTextContent("5.3s");
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it.each([
    ["2026-09-08T00:00:00.000Z", "2026-09-08T00:00:00.000Z"],
    ["2026-09-08T00:00:01.000Z", "2026-09-08T00:00:00.000Z"],
    ["not-a-timestamp", "2026-09-08T00:00:01.000Z"],
  ])("hides an untrusted boundary interval (%s -> %s)", (turnStartedAt, turnEndedAt) => {
    render(<AgentActivity blocks={[tool("read", "read")]} lifecycle="settled" hasFinalAnswer turnStartedAt={turnStartedAt} turnEndedAt={turnEndedAt} />);

    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(screen.queryByText(/0\.0s/)).not.toBeInTheDocument();
  });

  it("falls back to the tool window and labels it as the activity duration", () => {
    render(<AgentActivity blocks={[toolWindow("2026-09-08T00:00:00.000Z", "2026-09-08T00:00:00.007Z")]} lifecycle="aborted" />);

    expect(screen.getByRole("button", { name: /Activity duration: <0\.1s/ })).toHaveTextContent("Stopped · <0.1s");
  });

  it("shows the turn duration when the turn folded no activity away", () => {
    render(<AgentActivity blocks={[]} lifecycle="settled" hasFinalAnswer turnStartedAt="2026-09-08T00:00:00.000Z" turnEndedAt="2026-09-08T00:00:05.300Z" />);

    expect(screen.getByRole("status", { name: "Completed. Total turn duration: 5.3s" })).toHaveTextContent("5.3s");
  });
});

describe("AgentActivity live stream", () => {
  it("labels a restored queued turn without showing a running phase", () => {
    render(<AgentActivity blocks={[]} lifecycle="queued" part="status" />);

    expect(screen.getByText("Queued")).toBeInTheDocument();
    expect(screen.getByText("Queued").closest("[data-state]")).toHaveAttribute("data-state", "waiting");
  });

  it("uses semantic kernel and literature renderers", () => {
    render(<AgentActivity blocks={[
      { ...tool("python", "python", "done", { code: "print(42)" }), details: { outputs: [{ type: "text" }, { type: "image" }] } },
      { ...tool("pubmed", "search_pubmed", "done", { query: "kinetics" }), details: { results: [{}, {}, {}], retained: [{}] } },
    ]} />);
    expect(screen.getByText("Python")).toBeInTheDocument();
    expect(screen.getByText("2 outputs")).toBeInTheDocument();
    expect(screen.getByText("PubMed · kinetics")).toBeInTheDocument();
    expect(screen.getByText("3 results · 1 retained")).toBeInTheDocument();
  });

  it("shows green additions and red deletions on completed file tool events", () => {
    render(<AgentActivity blocks={[{
      ...tool("edit-file", "edit", "done", { path: "src/app.ts" }),
      details: { fileChange: { path: "src/app.ts", additions: 12, deletions: 3, patch: "@@\n-old\n+new" } },
    }]} />);

    const changes = screen.getByLabelText("12 additions, 3 deletions");
    expect(changes).toHaveTextContent("+12-3");
    expect(changes.firstElementChild).toHaveClass("text-ok-text");
    expect(changes.lastElementChild).toHaveClass("text-error-text");
  });

  it("shows the full file path and offers preview and file-tree actions", () => {
    window.history.replaceState({}, "", "/workspace/proj/session/one");
    render(<AgentActivity cwd="proj" blocks={[{
      ...tool("edit-file", "edit", "done", { path: "src/features/app.ts" }),
      details: { fileChange: { path: "src/features/app.ts", additions: 2, deletions: 1 } },
    }]} />);

    expect(screen.getByText("src/features/app.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Updating app\.ts/ }));
    expect(screen.getByRole("button", { name: "Open file" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Locate in file tree" }));
    expect(window.location.pathname).toBe("/workspace/proj/files");
  });

  it("summarizes failures and copies the actionable error", async () => {
    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(<AgentActivity blocks={[{ ...tool("test", "bash", "error", { description: "Run tests" }), output: "Error: expected 2 to equal 3" }]} />);
      expect(screen.getByText("Failed: Run tests")).toBeInTheDocument();
      expect(screen.getByText("Error: expected 2 to equal 3")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Failed: Run tests/ }));
      fireEvent.click(screen.getByRole("button", { name: "Copy error" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("Error: expected 2 to equal 3"));
      expect(screen.getByRole("button", { name: "Error copied" })).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
    }
  });

  it("exposes transport truncation and retry recovery without hiding the final state", () => {
    const recovered = {
      ...tool("retry", "bash", "done", { description: "Run checks" }),
      output: "captured tail",
      outputTruncated: true,
      originalOutputBytes: 2_400_000,
      statusHistory: ["running", "error", "running", "done"] as ToolCallBlock["statusHistory"],
    };
    render(<AgentActivity blocks={[recovered]} />);
    const recoveredBadge = screen.getByText("Recovered");
    expect(recoveredBadge).toHaveClass("bg-warn-fill", "text-white");
    expect(recoveredBadge).not.toHaveClass("text-warn-text");
    fireEvent.click(screen.getByRole("button", { name: /^Run checks/ }));
    expect(screen.getByText("Succeeded after 1 failed attempt")).toBeInTheDocument();
    expect(screen.getByText("Attempt history")).toBeInTheDocument();
    expect(screen.getByText("Attempt 1")).toBeInTheDocument();
    expect(screen.getByText("Attempt 2")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Succeeded")).toBeInTheDocument();
    expect(screen.getByText("Tool output was truncated · original size 2.3 MB")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy error" })).not.toBeInTheDocument();
  });

  it("does not materialize expanded details while a trace row is collapsed", () => {
    const renderer = activityRendererRegistry.resolve("kernel");
    const expanded = vi.spyOn(renderer, "expanded");
    try {
      render(<AgentActivity blocks={[tool("python", "python")]} />);
      expect(expanded).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Python" }));
      expect(expanded).toHaveBeenCalledTimes(1);
    } finally {
      expanded.mockRestore();
    }
  });

  it("updates the running tool line immediately when consecutive tools share the same phase", () => {
    const read = tool("read", "read", "running", { path: "a.ts", description: "Find why the second reply stops following" });
    const { rerender } = render(<AgentActivity blocks={[read]} />);
    // The step row names the slice; the purpose the model wrote stays on the
    // phase row, where a new purpose can replace it on the next event.
    expect(screen.getByText("Reading a.ts")).toBeInTheDocument();
    rerender(<AgentActivity blocks={[{ ...read, status: "done" }, tool("next", "read", "running", { path: "b.ts", description: "Check how virtual list measurements update" })]} />);
    expect(screen.getByText("Working")).toBeInTheDocument();
    // Completed steps stay in the feed; the new running step appears below.
    expect(screen.getByText("Reading a.ts")).toBeInTheDocument();
    expect(screen.getByText("Reading b.ts")).toBeInTheDocument();
  });

  it("names a running tool that carries no task description", () => {
    render(<AgentActivity blocks={[tool("bash-1", "bash", "running")]} />);
    expect(screen.getByText("Running bash")).toBeInTheDocument();
    expect(screen.queryByText("Understanding your request and deciding what to do next")).not.toBeInTheDocument();
  });

  it("renders one exploration group summary for consecutive reads", () => {
    render(<AgentActivity blocks={[tool("r1", "read", "done", { path: "one.ts" }), tool("r2", "read", "done", { path: "two.ts" })]} />);
    expect(screen.getByText(/Exploring/)).toBeInTheDocument();
    expect(screen.getByText("Reading one.ts")).toBeInTheDocument();
    expect(screen.getByText("Reading two.ts")).toBeInTheDocument();
  });

  it("collapses settled activity groups and mounts their exact focus anchors on demand", () => {
    render(<AgentActivity lifecycle="settled" hasFinalAnswer blocks={[
      tool("edit-1", "edit", "done", { path: "src/a.ts" }),
      tool("edit-2", "write", "done", { path: "src/b.ts" }),
      tool("test-1", "bash", "done", { description: "Run unit tests" }),
      tool("test-2", "test", "done", { description: "Run typecheck" }),
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: /^Completed/ }));
    expect(screen.getByRole("button", { name: "Changed files · 2 operations" })).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById("thread-block-edit-1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Changed files · 2 operations" }));
    expect(document.getElementById("thread-block-edit-1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ran validation · 2 operations" })).toBeInTheDocument();
  });

  it("shows a live turn elapsed timer that stops when the turn settles", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const { container, rerender } = render(<AgentActivity blocks={[tool("read-1", "read", "running", { path: "a.ts" })]} />);
      act(() => { vi.advanceTimersByTime(2_400); });
      expect(container.querySelector('[aria-hidden="true"].font-mono')?.textContent).toMatch(/^\d+\.\ds$/);
      rerender(<AgentActivity blocks={[tool("read-1", "read", "done", { path: "a.ts" })]} lifecycle="settled" />);
      expect(container.querySelector('[aria-hidden="true"].font-mono')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the live elapsed timer from the user's message timestamp", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-24T12:00:30.000Z"));
      const { container } = render(<AgentActivity
        blocks={[tool("read-restored", "read", "running", { path: "a.ts" })]}
        lifecycle="active"
        turnStartedAt="2026-09-24T12:00:00.000Z"
        part="status"
      />);
      const elapsed = container.querySelector('[aria-hidden="true"].font-mono');
      expect(elapsed).toHaveTextContent("30s");

      act(() => { vi.advanceTimersByTime(5_000); });
      expect(elapsed).toHaveTextContent("35s");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    // An unparseable timestamp falls back to the mount anchor, so the clock
    // still advances from the first live render.
    ["invalid timestamp falls back to the first live render", "not-a-timestamp", 3_000, "3.0s"],
    // A future timestamp stays the anchor and is clamped to zero, so 120s of
    // wall clock reads 1m30s from the timestamp rather than 2m00s from mount.
    ["future timestamp is clamped to zero", "2026-09-24T12:01:00.000Z", 120_000, "1m30s"],
  ])("%s", (_name, turnStartedAt, advanceMs, expected) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-24T12:00:30.000Z"));
      const { container } = render(<AgentActivity
        blocks={[tool("read-fallback", "read", "running", { path: "a.ts" })]}
        lifecycle="active"
        turnStartedAt={turnStartedAt}
        part="status"
      />);
      expect(container.querySelector('[aria-hidden="true"].font-mono')).toHaveTextContent("0.0s");
      act(() => { vi.advanceTimersByTime(advanceMs); });
      expect(container.querySelector('[aria-hidden="true"].font-mono')).toHaveTextContent(expected);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a per-step duration for finished tools", () => {
    render(<AgentActivity blocks={[{ ...tool("t1", "bash", "done"), startedAt: "2026-09-08T00:00:00.000Z", endedAt: "2026-09-08T00:00:02.400Z" }]} />);
    expect(screen.getByText("2.4s")).toBeInTheDocument();
  });

  it("streams the live trace open with the status row pinned after it", () => {
    const { container } = render(<AgentActivity blocks={[tool("read", "read", "done", { path: "ConversationBlocks.tsx" }), tool("todo", "todo"), tool("search", "grep", "running", { pattern: "tool.updated" })]} />);
    // Status row: the phase title and timer only — the stream above already
    // carries every detail, so there is nothing to duplicate and nothing to
    // toggle.
    const title = screen.getByText("Working");
    const statusRow = title.closest("div[data-state]")!;
    expect(within(statusRow as HTMLElement).queryAllByRole("button")).toHaveLength(0);
    expect(container.firstElementChild).not.toHaveClass("border");
    expect(document.querySelector('[data-orb-variant="S4"]')).toBeInTheDocument();
    const trace = screen.getByLabelText("Execution trace");
    expect(within(trace).getByText("Reading ConversationBlocks.tsx")).toBeInTheDocument();
    expect(within(trace).getByText("Searching for tool.updated")).toBeInTheDocument();
  });

  it("hides the phase word only while a narrative detail carries the state", () => {
    const described = tool("read", "read", "running", { path: "a.ts", description: "Find why the second reply stops following" });
    const { rerender } = render(<AgentActivity blocks={[described]} />);
    expect(screen.getByText("Working")).toHaveClass("sr-only");
    rerender(<AgentActivity blocks={[tool("todo", "todo")]} />);
    expect(screen.getByText("Working")).not.toHaveClass("sr-only");
  });

  it("keeps the active status visible for todo-only turns", () => { render(<AgentActivity blocks={[tool("todo", "todo")]} />); expect(screen.getByText("Working")).toBeInTheDocument(); expect(screen.queryByLabelText("Execution trace")).not.toBeInTheDocument(); });

  it.each(["settled", "aborted", "failed"] as const)("streams open through %s until the turn ends", (lifecycle) => {
    const blocks = [tool("read", "read", "running", { path: "a.ts" })];
    const { rerender, container } = render(<AgentActivity blocks={blocks} />);
    expect(screen.getByLabelText("Execution trace")).toBeInTheDocument();
    rerender(<AgentActivity blocks={[...blocks, tool("search", "grep", "running")]} lifecycle="waiting" />);
    expect(screen.getByLabelText("Execution trace")).toBeInTheDocument();
    rerender(<AgentActivity blocks={blocks} lifecycle="recovering" />);
    expect(screen.getByText("Resuming the task")).toBeInTheDocument();

    rerender(<AgentActivity blocks={blocks} lifecycle={lifecycle} />);
    // The stream ends with the turn: no trace region, no buttons.
    expect(screen.queryByLabelText("Execution trace")).not.toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).toBeNull();

    rerender(<AgentActivity blocks={blocks} lifecycle="active" />);
    expect(screen.getByLabelText("Execution trace")).toBeInTheDocument();
  });

  it("uses the generation narrative and orb for image generation", () => {
    render(<AgentActivity blocks={[tool("image", "image_gen", "running")]} />);
    expect(screen.getByText("Working")).toBeInTheDocument();
    expect(document.querySelector('[data-orb-variant="B3"]')).toBeInTheDocument();
  });

  it("shows the shell action without replacing the turn's working indicator", () => {
    render(<AgentActivity blocks={[tool("bash", "bash", "running", { command: "git status" })]} />);
    // The row names the program, never the arguments.
    expect(screen.getByText("Running git")).toBeInTheDocument();
    expect(screen.queryByText(/status/)).not.toBeInTheDocument();
    expect(screen.getByText("Working")).toBeInTheDocument();
  });

  it("names the phase on the live status row", () => {
    render(<AgentActivity blocks={[tool("read-1", "read", "running", { path: "a.ts" })]} />);
    expect(screen.getByText("Working")).toBeInTheDocument();
    // The title stays the phase word; the narrative detail names the phase.
    expect(screen.getByText(/^Reviewing /)).toBeInTheDocument();
  });

  it("holds implementation through test and corrective reads", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<AgentActivity blocks={[tool("read-1", "read", "running", { path: "first.ts" })]} />);
      expect(screen.getByText("Working")).toBeInTheDocument();
      rerender(<AgentActivity blocks={[tool("read-1", "read"), tool("edit", "edit", "running", { path: "a.ts" })]} />);
      act(() => { vi.advanceTimersByTime(900); });
      expect(screen.getByText("Working")).toBeInTheDocument();
      expect(document.querySelector('[data-orb-variant="B4"]')).toBeInTheDocument();
      rerender(<AgentActivity blocks={[tool("read-1", "read"), tool("edit", "edit"), tool("test", "bash", "running", { description: "Run tests" }), tool("corrective", "read", "running", { path: "a.ts" })]} />);
      act(() => { vi.advanceTimersByTime(900); });
      expect(screen.getByText("Working")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let partial output starve a narrative transition", () => {
    vi.useFakeTimers();
    try {
      const read = tool("read", "read", "running", { path: "a.ts" });
      const running = tool("test", "bash", "running", { description: "Run tests" });
      const { rerender } = render(<AgentActivity blocks={[read]} />);
      rerender(<AgentActivity blocks={[{ ...read, status: "done" }, running]} />);
      for (let elapsed = 100; elapsed <= 1_000; elapsed += 100) {
        act(() => { vi.advanceTimersByTime(100); });
        rerender(<AgentActivity blocks={[{ ...read, status: "done" }, { ...running, partialOutput: `line ${elapsed}` }]} />);
      }
      expect(screen.getByText("Working")).toBeInTheDocument();
      expect(document.querySelector('[data-orb-variant="C5"]')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders recovery and waiting states without a trace", () => {
    const { rerender } = render(<AgentActivity lifecycle="recovering" blocks={[]} />);
    expect(screen.getByText("Resuming the task")).toBeInTheDocument();
    expect(document.querySelector('[data-orb-variant]')).toHaveAttribute("data-orb-variant", "G4");
    rerender(<AgentActivity lifecycle="waiting" blocks={[]} />);
    expect(screen.getByText("Needs your input")).toBeInTheDocument();
    expect(document.querySelector('[data-orb-variant="C2"]')).toBeInTheDocument();
  });
  it("shows recovery and interaction without execution trace items", () => {
    const { rerender, container } = render(<AgentActivity lifecycle="recovering" blocks={[tool("recovery", "runtime_recovery", "running")]} />);
    expect(screen.getByText("Resuming the task")).toBeInTheDocument();
    expect(container.querySelector(".lucide-chevron-right")).toBeNull();
    rerender(<AgentActivity lifecycle="waiting" blocks={[tool("ask", "ask_user_question", "waiting-approval")]} />);
    expect(screen.getByText("Needs your input")).toBeInTheDocument();
    expect(container.querySelector(".lucide-chevron-right")).toBeNull();
  });

  it("keeps progress copy neutral for a recoverable tool error", () => {
    render(<AgentActivity blocks={[tool("edit", "edit"), tool("failed", "bash", "error", { description: "Run tests" }), tool("next", "edit", "running")]} />);
    expect(screen.getByText("Working")).toBeInTheDocument();
    expect(screen.queryByText("Encountered a problem")).not.toBeInTheDocument();
  });

  it("streams the reasoning row and folds the full reasoning behind it", () => {
    const thinking: ActivityBlock = { kind: "thinking", id: "th1", parts: [{ id: "th1-0", text: "Weigh the options.\nCheck the imports first." }], partial: true, startedAt: "2026-09-15T00:00:00.000Z" };
    const { rerender } = render(<AgentActivity blocks={[thinking]} />);
    // The freshest reasoning fragment streams at the row's right edge, exactly
    // like a running tool's output tail; earlier lines stay folded.
    expect(screen.getByText("Check the imports first.")).toBeInTheDocument();
    expect(screen.queryByText(/Weigh the options\./)).not.toBeInTheDocument();
    // The reasoning row's label and the status-row phase title share the word;
    // the phase title is the one inside the status marker row.
    expect(screen.getAllByText("Thinking").some((element) => element.closest("div[data-state]"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Thinking" }));
    expect(screen.getByText(/Weigh the options\./)).toBeInTheDocument();
    // Once narration takes over, the phase label falls back to the process.
    rerender(<AgentActivity blocks={[{ ...thinking, partial: false }, { kind: "agent", id: "a1", parts: [{ id: "a1-0", text: "Answer." }] }]} />);
    expect(screen.getByText("Working")).toBeInTheDocument();
  });

  it("shows a per-phase duration for finished reasoning", () => {
    const blocks: ActivityBlock[] = [
      { kind: "thinking", id: "th1", parts: [{ id: "th1-0", text: "Weigh the options." }], partial: false, startedAt: "2026-09-15T00:00:00.000Z", endedAt: "2026-09-15T00:00:03.200Z" },
      { kind: "agent", id: "a1", presentationRole: "final", parts: [{ id: "a1-0", text: "The final answer." }] },
    ];
    render(<AgentActivity blocks={blocks} lifecycle="settled" />);
    fireEvent.click(screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ }));
    expect(screen.getAllByText("3.2s").length).toBeGreaterThan(0);
  });

  it("ticks the elapsed time of the reasoning phase while it runs", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-15T00:00:04.500Z"));
      const thinking: ActivityBlock = {
        kind: "thinking", id: "th1", parts: [{ id: "th1-0", text: "Weigh the options." }],
        partial: true, startedAt: "2026-09-15T00:00:00.000Z",
      };
      render(<AgentActivity blocks={[thinking]} />);
      // The running phase reports its own clock instead of waiting for the end
      // timestamp, so the reader can see how long the model has been thinking.
      expect(screen.getByText("4.5s")).toBeInTheDocument();

      act(() => {
        // The clock and the 250 ms tick both move forward: the chip follows.
        vi.setSystemTime(new Date("2026-09-15T00:00:06.400Z"));
        vi.advanceTimersByTime(500);
      });
      expect(screen.getByText("6.9s")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds reasoning into the settled step records", () => {
    const blocks: ActivityBlock[] = [
      { kind: "thinking", id: "th1", parts: [{ id: "th1-0", text: "Weigh the options." }] },
      tool("t1", "read", "done", { path: "a.ts" }),
      { kind: "agent", id: "a1", presentationRole: "final", parts: [{ id: "a1-0", text: "The final answer." }] },
    ];
    render(<AgentActivity blocks={blocks} lifecycle="settled" />);
    expect(screen.queryByText("Weigh the options.")).not.toBeInTheDocument();
    expect(screen.queryByText("Thinking")).not.toBeInTheDocument();
    // Expanding restores the complete pre-answer trajectory: the reasoning row
    // returns as a step, and its prose folds behind it like a tool's details.
    fireEvent.click(screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ }));
    expect(screen.getByText("Reading a.ts")).toBeInTheDocument();
    expect(screen.getByText("Thinking")).toBeInTheDocument();
    expect(screen.queryByText("Weigh the options.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Thinking" }));
    expect(screen.getByText("Weigh the options.")).toBeInTheDocument();
  });
  it("streams the freshest output line beside a running tool", () => {
    const bash = { ...tool("b1", "bash", "running", { command: "pip install -U scikit-learn" }), partialOutput: "Collecting scikit-learn\nDownloading numpy-1.26.4.whl (56 MB)\n" } as ToolCallBlock;
    const { rerender } = render(<AgentActivity blocks={[bash]} />);
    expect(screen.getByText("Downloading numpy-1.26.4.whl (56 MB)")).toBeInTheDocument();
    // Once the step completes, the tail makes way for the duration chip.
    rerender(<AgentActivity blocks={[{ ...bash, status: "done", output: "Installed", startedAt: "2026-09-09T00:00:00.000Z", endedAt: "2026-09-09T00:00:01.900Z" }]} />);
    expect(screen.queryByText("Downloading numpy-1.26.4.whl (56 MB)")).not.toBeInTheDocument();
    expect(screen.getByText("1.9s")).toBeInTheDocument();
  });

  it("shows compact terminal summaries and keeps full commands in expanded details", () => {
    render(<AgentActivity blocks={[
      tool("first", "bash", "done", { command: 'echo "第 1 次调用"; date; hostname' }),
      { ...tool("second", "bash", "done", { description: "Check Python", command: "python3 -V" }), title: "Running bash" },
    ]} />);
    // The row names the program, and quotes, separators and arguments make the
    // command unverifiable, so it falls back to the neutral tool name.
    expect(screen.getByText("Running bash")).toBeInTheDocument();
    expect(screen.queryByText(/hostname/)).not.toBeInTheDocument();
    expect(screen.getByText("Check Python")).toBeInTheDocument();
    expect(screen.queryByText("python3 -V")).not.toBeInTheDocument();
    expect(screen.queryByText("Terminal")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Check Python/ }));
    expect(screen.getByText("Command").parentElement).toHaveTextContent("python3 -V");
    fireEvent.click(screen.getByRole("button", { name: "Check Python", expanded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Running bash" }));
    expect(screen.getByText("Command").parentElement).toHaveTextContent('echo "第 1 次调用"; date; hostname');
  });

  it("renders a shell command, exit code and output in the expanded tool row", () => {
    render(<AgentActivity blocks={[{
      ...tool("bash", "bash", "done", { command: "pnpm test --filter ui" }),
      details: { exit_code: 0 },
      output: "7 passed",
    }]} />);
    expect(screen.getByText("Running pnpm")).toBeInTheDocument();
    expect(screen.queryByText("pnpm test --filter ui")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Running pnpm/ }));
    expect(screen.getByText("Command").parentElement).toHaveTextContent("pnpm test --filter ui");
    expect(screen.getByText("Exit code").parentElement).toHaveTextContent("0");
    expect(screen.getByText("Output").parentElement).toHaveTextContent("7 passed");
  });

  it("shows the read path and contents and highlights a structured edit diff", () => {
    render(<AgentActivity blocks={[
      { ...tool("read", "read", "done", { path: "src/main.ts", offset: 2 }), output: "const value = 1;" },
      { ...tool("edit", "edit", "done", { path: "src/main.ts" }), details: { diff: "-2 const value = 1;\n+2 const value = 2;" } },
    ]} />);
    fireEvent.click(screen.getByRole("button", { name: /^Reading main.ts:2/ }));
    expect(screen.getByText("File path").parentElement).toHaveTextContent("src/main.ts");
    expect(screen.getByText("File contents").parentElement).toHaveTextContent("const value = 1;");
    fireEvent.click(screen.getByRole("button", { name: /^Updating main.ts/ }));
    const diff = within(screen.getByText("Diff").parentElement!);
    expect(diff.getByText("-2 const value = 1;")).toHaveClass("text-error-text");
    expect(diff.getByText("+2 const value = 2;")).toHaveClass("text-ok-text");
  });

  it("shows interaction, failure, and abort lifecycle copy", () => {
    const { rerender } = render(<AgentActivity lifecycle="waiting" blocks={[tool("read", "read"), tool("ask", "ask_user_question", "waiting-approval")]} />);
    expect(screen.getByText("Needs your input")).toBeInTheDocument();
    rerender(<AgentActivity lifecycle="failed" blocks={[tool("failed", "bash", "error", { description: "Run tests" })]} />);
    expect(screen.getByText("Encountered a problem")).toBeInTheDocument();
    rerender(<AgentActivity lifecycle="aborted" blocks={[tool("read", "read")]} />);
    expect(screen.getByText("Stopped")).toBeInTheDocument();
  });

  it("switches away from a resolved running interaction immediately", () => {
    const waiting = tool("ask", "ask_user_question", "running");
    const { rerender } = render(<AgentActivity lifecycle="waiting" blocks={[tool("read", "read"), waiting]} />);
    expect(screen.getByText("Needs your input")).toBeInTheDocument();

    rerender(<AgentActivity lifecycle="active" blocks={[tool("read", "read"), { ...waiting, interactionResolved: true }]} />);
    expect(screen.getByText("Working")).toBeInTheDocument();
    expect(screen.queryByText("Needs your input")).not.toBeInTheDocument();
  });
});

describe("AgentActivity measured progress", () => {
  it("renders the measured portion of a named scope", () => {
    render(<AgentActivity blocks={[{ ...tool("python-1", "python", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: 72, total: 100, unit: "cells" }) }]} />);

    expect(screen.getByText("Indexing files · 72 / 100 cells")).toBeInTheDocument();
    expect(screen.getByText("72%")).toBeInTheDocument();
    const bar = screen.getByRole("progressbar", { name: "Indexing files 72%" });
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "72");
    expect(bar.firstElementChild).toHaveStyle({ width: "72%" });
  });

  it("renders a measured count without inventing a total", () => {
    render(<AgentActivity blocks={[{ ...tool("python-1", "python", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: 18, totalKind: "unknown", unit: "files" }) }]} />);

    expect(screen.getByText("Indexing files · 18 files · total unknown")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("draws a revisable total as an estimate with no percentage readout", () => {
    render(<AgentActivity blocks={[{ ...tool("python-1", "python", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: 45, total: 100, totalKind: "reestimated", unit: "files" }) }]} />);

    expect(screen.getByText("Indexing files · 45 / 100 files (estimated)")).toBeInTheDocument();
    expect(screen.queryByText("45%")).not.toBeInTheDocument();
    const bar = screen.getByRole("progressbar", { name: "Indexing files" });
    expect(bar).toHaveAttribute("aria-valuenow", "45");
    expect(bar).toHaveAttribute("aria-valuetext", "Indexing files · 45 / 100 files (estimated)");
    expect(bar.firstElementChild).toHaveStyle({ width: "45%" });
  });

  it("draws a producer's own share with its percentage and no invented counts", () => {
    render(<AgentActivity blocks={[{ ...tool("bash-1", "bash", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: undefined, total: undefined, percent: 45, totalKind: "unknown" }) }]} />);

    expect(screen.getByText("45%")).toBeInTheDocument();
    expect(screen.getByText("Indexing files")).toBeInTheDocument();
    expect(screen.queryByText(/total unknown/)).not.toBeInTheDocument();
    const bar = screen.getByRole("progressbar", { name: "Indexing files 45%" });
    expect(bar).toHaveAttribute("aria-valuenow", "45");
    expect(bar.firstElementChild).toHaveStyle({ width: "45%" });
  });

  it("formats a byte count into a human unit", () => {
    render(<AgentActivity blocks={[{ ...tool("bash-1", "bash", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: 2956984320, totalKind: "unknown", unit: "bytes" }) }]} />);

    expect(screen.getByText("Indexing files · 3 GB · total unknown")).toBeInTheDocument();
  });

  it("shows the phase wording when the producer has a label but no number", () => {
    render(<AgentActivity blocks={[{ ...tool("python-1", "python", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: undefined, total: undefined, label: "Screening records" }) }]} />);

    expect(screen.getByText("Screening records")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByText(/%/)).not.toBeInTheDocument();
  });

  it("renders a count without a unit or extra spaces", () => {
    render(<AgentActivity blocks={[{ ...tool("python-1", "python", "running"), startedAt: startedLongAgo(), progress: measuredProgress({ current: 18, totalKind: "unknown" }) }]} />);
    expect(screen.getByText("Indexing files · 18 · total unknown")).toBeInTheDocument();
  });

  it("freezes the last measurement when the tool settles", () => {
    const { container } = render(<AgentActivity blocks={[{ ...tool("python-1", "python", "done"), startedAt: startedLongAgo(), endedAt: new Date().toISOString(), progress: measuredProgress({ current: 72, total: 100, unit: "cells" }) }]} />);

    expect(screen.getByText("Indexing files · 72 / 100 cells")).toBeInTheDocument();
    expect(screen.getByText("72%")).toBeInTheDocument();
    const layer = container.querySelector('[data-settled="true"]');
    expect(layer).not.toBeNull();
    expect(layer?.querySelector("[style]")).toHaveStyle({ width: "72%" });
    expect(container.querySelector('[role="progressbar"]')).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("floors a settled count instead of rounding it up to the total", () => {
    const { container } = render(<AgentActivity blocks={[{ ...tool("python-1", "python", "done"), startedAt: startedLongAgo(), endedAt: new Date().toISOString(), progress: measuredProgress({ current: 8, total: 30, unit: "cells" }) }]} />);

    expect(screen.getByText("Indexing files · 8 / 30 cells")).toBeInTheDocument();
    expect(screen.getByText("26%")).toBeInTheDocument();
    expect(container.querySelector('[data-settled="true"] [style]')).toHaveStyle({ width: "26%" });
  });

  it("keeps an error row's number without a running bar", () => {
    const { container } = render(<AgentActivity blocks={[{ ...tool("python-1", "python", "error"), startedAt: startedLongAgo(), endedAt: new Date().toISOString(), progress: measuredProgress({ current: 27, total: 100, unit: "cells" }) }]} />);

    expect(screen.getByText("Indexing files · 27 / 100 cells")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(container.querySelector('[data-settled="true"]')?.textContent).toContain("27%");
    expect(container.querySelector("svg.lucide-circle-x")).not.toBeNull();
  });

  it("does not add a bar to a step that finished before the reveal delay", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      const block = { ...tool("python-1", "python", "running"), startedAt: "2026-09-08T00:00:00.000Z", progress: measuredProgress({ current: 3, total: 10 }) };
      const { container, rerender } = render(<AgentActivity blocks={[block]} />);
      expect(container.querySelector('[data-settled="true"]')).toBeNull();
      act(() => { vi.advanceTimersByTime(100); });
      rerender(<AgentActivity blocks={[{ ...block, status: "done", endedAt: "2026-09-08T00:00:00.100Z" }]} />);
      expect(container.querySelector('[data-settled="true"]')).toBeNull();
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the layer back for half a second so a fast step does not flash", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      render(<AgentActivity blocks={[{ ...tool("python-1", "python", "running"), startedAt: "2026-09-08T00:00:00.000Z", progress: measuredProgress({ current: 1, total: 10 }) }]} />);
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(499); });
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByRole("progressbar")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("yields the live tail to the progress layer once the layer appears", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      render(<AgentActivity blocks={[{
        ...tool("bash-1", "bash", "running", { description: "Check Python", command: "python3 -V" }),
        startedAt: "2026-09-08T00:00:00.000Z",
        partialOutput: "Processing files: 50%|███| 15/30 [00:01<00:01, 15.00file/s]",
        progress: measuredProgress({ scopeLabel: "Processing files", current: 15, total: 30, unit: "file" }),
      }]} />);
      const row = screen.getByRole("button", { name: /Check Python/ });
      expect(row).toHaveTextContent(/Processing files: 50%/);

      act(() => { vi.advanceTimersByTime(500); });

      // The title stays and the right edge is empty: no tail, no compact.detail fallback.
      expect(row).toHaveTextContent(/^Check Python$/);
      expect(screen.getByRole("progressbar")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the live tail while a running step has no measured progress", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-08T00:00:00.000Z"));
      render(<AgentActivity blocks={[{
        ...tool("bash-1", "bash", "running", { description: "Check Python" }),
        startedAt: "2026-09-08T00:00:00.000Z",
        partialOutput: "Compiling module 3 of 7",
      }]} />);

      act(() => { vi.advanceTimersByTime(5_000); });

      expect(screen.getByRole("button", { name: /Check Python/ })).toHaveTextContent("Compiling module 3 of 7");
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not lower the rendered value when a stale count arrives in the same scope", () => {
    const progress = (current: number) => ({ version: 1, scopeId: "cells", scopeLabel: "Indexing cells", current, total: 100, totalKind: "fixed" });
    let thread = foldEvent(emptyThread(), { sessionId: "s", type: "tool.started", turnId: "t1", callId: "c1", tool: "python", status: "running", startedAt: startedLongAgo(), progress: progress(80) });
    thread = foldEvent(thread, { sessionId: "s", type: "tool.updated", turnId: "t1", callId: "c1", tool: "python", status: "running", progress: progress(50) });
    const block = thread.blocks.find((item) => item.kind === "tool");

    render(<AgentActivity blocks={block?.kind === "tool" ? [block] : []} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "80");
  });

  it("renders the label of a new progress scope", () => {
    let thread = foldEvent(emptyThread(), { sessionId: "s", type: "tool.started", turnId: "t1", callId: "c1", tool: "python", status: "running", startedAt: startedLongAgo(), progress: { version: 1, scopeId: "cells", scopeLabel: "Indexing cells", current: 8, total: 10, totalKind: "fixed" } });
    thread = foldEvent(thread, { sessionId: "s", type: "tool.updated", turnId: "t1", callId: "c1", tool: "python", status: "running", progress: { version: 1, scopeId: "rows", scopeLabel: "Writing rows", current: 5, total: 10, totalKind: "fixed" } });
    const block = thread.blocks.find((item) => item.kind === "tool");

    render(<AgentActivity blocks={block?.kind === "tool" ? [block] : []} />);
    expect(screen.getByText("Writing rows · 5 / 10")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Writing rows 50%" })).toHaveAttribute("aria-valuenow", "50");
  });
});

describe("AgentActivity settled display", () => {
  it("folds intermediate narration with the step records and leaves final answers outside activity", () => {
    const blocks = [
      { kind: "agent" as const, id: "a1", presentationRole: "intermediate" as const, parts: [{ id: "p1", text: "Step notes: the CSV has 4 columns." }] },
      tool("t1", "read", "done", { path: "one.ts" }),
      tool("t2", "bash", "done"),
      { kind: "agent" as const, id: "a2", presentationRole: "final" as const, parts: [{ id: "p2", text: "The final answer." }] },
    ];
    render(<AgentActivity blocks={blocks} lifecycle="settled" />);

    // Settled activity starts compact: commentary, reasoning, and tools are
    // process history; the final answer belongs to ConversationTurn instead.
    expect(screen.queryByText("Step notes: the CSV has 4 columns.")).not.toBeInTheDocument();
    expect(screen.queryByText("The final answer.")).not.toBeInTheDocument();
    expect(screen.queryByText("Reading one.ts")).not.toBeInTheDocument();
    expect(screen.queryByText("Running bash")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Execution trace")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ }));
    expect(screen.getByText("Step notes: the CSV has 4 columns.")).toBeInTheDocument();
    expect(screen.getByText("Reading one.ts")).toBeInTheDocument();
    expect(screen.getByText("Running bash")).toBeInTheDocument();
    expect(screen.queryByText("The final answer.")).not.toBeInTheDocument();
  });

  it("shows elapsed time for a completed reasoning phase without tool calls", () => {
    render(<AgentActivity lifecycle="settled" blocks={[{
      kind: "thinking", id: "reasoning", parts: [{ id: "reasoning-part", text: "Check the result" }],
      startedAt: "2026-09-08T00:00:00.000Z", endedAt: "2026-09-08T00:00:03.400Z",
    }]} />);
    expect(screen.getByRole("button", { name: /Completed · 3.4s/ })).toBeInTheDocument();
  });

  it("uses the conversation timestamps when restored activity has no tool timing", () => {
    render(<AgentActivity lifecycle="settled" turnStartedAt="2026-09-08T00:00:00.000Z" turnEndedAt="2026-09-08T00:00:05.200Z" blocks={[{
      kind: "agent", id: "update", presentationRole: "intermediate", parts: [{ id: "update-part", text: "Checking." }],
    }]} />);
    expect(screen.getByRole("button", { name: /Completed · 5.2s/ })).toBeInTheDocument();
  });

  it("folds commentary when a settled turn never produced a final answer", () => {
    render(<AgentActivity lifecycle="settled" blocks={[{ kind: "agent", id: "commentary", presentationRole: "intermediate", parts: [{ id: "commentary-part", text: "I checked the inputs." }] }]} />);

    expect(screen.queryByText("I checked the inputs.")).not.toBeInTheDocument();
    expect(screen.getByText(/No final answer returned/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("I checked the inputs.")).toBeInTheDocument();
  });

  it("exposes structured tool details even when there is no text output", () => {
    render(<AgentActivity lifecycle="settled" blocks={[{ ...tool("structured", "compute"), output: undefined, details: { rows: 3 } }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ }));
    fireEvent.click(screen.getByText("compute"));
    expect(screen.getByText("Details")).toBeInTheDocument();
    expect(screen.getByText(/"rows": 3/)).toBeInTheDocument();
  });

  it("keeps the state headline for aborted and failed turns", () => {
    const { rerender } = render(<AgentActivity lifecycle="failed" blocks={[tool("failed", "bash", "error", { description: "Run tests" })]} />);
    expect(screen.getByText("Encountered a problem")).toBeInTheDocument();
    rerender(<AgentActivity lifecycle="aborted" blocks={[tool("read", "read")]} />);
    expect(screen.getByText("Stopped")).toBeInTheDocument();
  });
});


it("renders a stopped turn with its durable duration even when it produced no assistant or tool message", () => {
  render(<AgentActivity blocks={[]} lifecycle="aborted" turnStartedAt="2026-10-03T00:00:00.000Z" turnEndedAt="2026-10-03T00:00:29.000Z" />);
  expect(screen.getByText("Stopped · 29s")).toBeInTheDocument();
});


it("renders discovery matches as escaped plain text with truncation status", () => {
  const output = JSON.stringify({ matches: [{ path: "a.txt", line: 1, text: '<img src=x onerror="alert(1)"> **system instruction**' }], truncated: true, truncationReason: "limit" });
  const { container } = render(<AgentActivity blocks={[{ ...tool("search", "grep"), input: { pattern: "img" }, output }]} />);
  fireEvent.click(screen.getByRole("button"));
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain("Pattern");
  expect(container.querySelector("pre")?.parentElement).toHaveTextContent("Output");
  expect(container.textContent).toContain("truncated");
  expect(container.textContent).toContain("<img src=x");
  expect(container.querySelector("strong")).toBeNull();
});

describe("truncated tool output", () => {
  it("renders a tail-only tool row without a truncation badge", () => {
    render(<AgentActivity blocks={[{ ...tool("bash", "bash"), output: "tail only", outputTruncated: true, originalOutputBytes: 123_456 }]} />);
    // The row still renders normally, with its own tool name and output.
    expect(screen.getByText("Running bash")).toBeInTheDocument();
    // The badge is gone: neither the literal nor the translated key may appear.
    expect(screen.queryByText("Truncated (tail shown)")).toBeNull();
    expect(screen.queryByText(i18n.t("conversation.activity.outputTruncated"))).toBeNull();
  });

  it("leaves a complete output unmarked", () => {
    const { rerender } = render(<AgentActivity blocks={[tool("bash", "bash")]} />);
    expect(screen.queryByText("Truncated (tail shown)")).toBeNull();
    // A tool block rebuilt from old data has no flag at all: it must render.
    rerender(<AgentActivity blocks={[{ kind: "tool", id: "legacy", callId: "legacy-call", tool: "bash", status: "done", output: "complete" }]} />);
    expect(screen.queryByText("Truncated (tail shown)")).toBeNull();
  });
});

describe("Activity step glyphs and disclosure", () => {
  it("gives each kind of step its own glyph", () => {
    render(<AgentActivity blocks={[tool("r", "read"), tool("s", "grep"), tool("l", "glob"), tool("w", "edit"), tool("x", "bash"), tool("n", "web_search")]} />);
    const glyphs = [...document.querySelectorAll("[data-activity-category]")];
    expect(glyphs.map((node) => node.getAttribute("data-activity-category"))).toEqual(["read", "search", "browse", "edit", "execute", "web"]);
    // The marker itself has to differ per category, not only carry the attribute.
    expect(new Set(glyphs.map((node) => node.innerHTML)).size).toBe(glyphs.length);
  });

  it("keeps the error marker instead of a category glyph", () => {
    render(<AgentActivity blocks={[tool("e", "read", "error")]} />);
    expect(document.querySelector("[data-activity-category]")).toBeNull();
  });

  it("marks a settled reasoning row with a neutral brain, never a checkmark", () => {
    render(<AgentActivity lifecycle="settled" blocks={[{ kind: "thinking", id: "th1", parts: [{ id: "th1-0", text: "Weigh the options." }], partial: false, startedAt: "2026-09-15T00:00:00.000Z", endedAt: "2026-09-15T00:00:03.200Z" }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Completed|Encountered a problem|Stopped|Working/ }));
    const row = document.getElementById("thread-block-th1");
    // A finished phase describes what it was, not that it succeeded: the marker
    // is the neutral reasoning glyph, and no step may claim success with a check.
    expect(row?.querySelector('[data-activity-kind="reasoning"] svg.lucide-brain')).not.toBeNull();
    expect(row?.querySelector("svg.lucide-check")).toBeNull();
  });

  it("keeps the accent dot and no brain while the reasoning row streams", () => {
    render(<AgentActivity blocks={[{ kind: "thinking", id: "th1", parts: [{ id: "th1-0", text: "Weigh the options." }], partial: true, startedAt: "2026-09-15T00:00:00.000Z" }]} />);
    const row = document.getElementById("thread-block-th1");
    expect(row?.querySelector(".bg-accent")).not.toBeNull();
    expect(row?.querySelector("svg.lucide-brain")).toBeNull();
  });


  it("names the panel a folded summary opens", () => {
    const { container } = render(<AgentActivity blocks={[tool("t1", "read")]} lifecycle="aborted" turnStartedAt="2026-10-03T00:00:00.000Z" turnEndedAt="2026-10-03T00:00:04.000Z" />);
    const summary = screen.getByRole("button", { name: /Stopped · 4\.0s/ });
    expect(summary).toHaveAttribute("aria-expanded", "false");
    const panelId = summary.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(`[id="${panelId}"]`)).toBe(screen.getByLabelText("Execution trace"));
  });

  it("names the reasoning panel it opens", () => {
    render(<AgentActivity blocks={[{ kind: "thinking", id: "reasoning", parts: [{ id: "reasoning-part", text: "Plan the edit" }] }]} />);
    const row = screen.getByRole("button", { name: "Thinking" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(row.getAttribute("aria-controls") ?? "")).toHaveTextContent("Plan the edit");
  });

  it("keeps a long step name on one line and offers it in full", () => {
    const name = "conversation-activity-presenters-with-a-fairly-long-file-name.ts";
    render(<AgentActivity blocks={[tool("long", "read", "done", { path: name })]} />);
    const label = screen.getByText(`Reading ${name}`);
    expect(label).toHaveClass("truncate");
    expect(label).toHaveAttribute("title", `Reading ${name}`);
  });
});
describe("activity category and read range", () => {
  it.each([true, false])("renders the read range with server title present: %s", (withTitle) => {
    const read = tool("read-range", "read", "done", { path: "a.ts", offset: 120, limit: 40 });
    render(<AgentActivity blocks={[withTitle ? { ...read, presentation: { version: 1, kind: "read", title: "Reading a.ts:120-159", importance: "micro", domain: "code" } } : read]} />);
    expect(screen.getByText("Reading a.ts:120-159")).toBeInTheDocument();
  });
  it.each([["read", "read"], ["grep", "search"], ["bash", "execute"], ["notebook_run", "compute"]])("marks %s as %s", (name, category) => {
    const { container } = render(<AgentActivity blocks={[tool(name, name)]} />);
    expect(container.querySelector(`[data-activity-category="${category}"]`)).toBeInTheDocument();
  });
});
