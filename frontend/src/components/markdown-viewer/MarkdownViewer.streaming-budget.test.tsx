import type { ComponentProps } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const renderPipeline = vi.hoisted(() => vi.fn());
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  const ActualMarkdown = actual.default;
  return {
    ...actual,
    default: (props: ComponentProps<typeof ActualMarkdown>) => {
      renderPipeline();
      return <ActualMarkdown {...props} />;
    },
  };
});

import { MarkdownViewer } from "./MarkdownViewer";
import {
  STREAMING_PLAIN_TEXT_MAX_BYTES,
  STREAMING_PLAIN_TEXT_MAX_LINES,
  exceedsStreamingMarkdownBudget,
} from "./streaming-markdown";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  renderPipeline.mockClear();
});

const lines = (count: number): string => Array.from({ length: count }, (_, index) => `Paragraph ${index + 1}\n`).join("\n");

describe("streaming render budget", () => {
  it("crosses at the first of the UTF-8 byte and line limits", () => {
    expect(exceedsStreamingMarkdownBudget("a".repeat(STREAMING_PLAIN_TEXT_MAX_BYTES))).toBe(false);
    expect(exceedsStreamingMarkdownBudget("a".repeat(STREAMING_PLAIN_TEXT_MAX_BYTES + 1))).toBe(true);
    expect(exceedsStreamingMarkdownBudget("中".repeat(5461))).toBe(false);
    expect(exceedsStreamingMarkdownBudget("中".repeat(5462))).toBe(true);
    expect(exceedsStreamingMarkdownBudget(Array(STREAMING_PLAIN_TEXT_MAX_LINES).fill("x").join("\n"))).toBe(false);
    expect(exceedsStreamingMarkdownBudget(Array(STREAMING_PLAIN_TEXT_MAX_LINES + 1).fill("x").join("\n"))).toBe(true);
  });

  it.each([
    ["short", "# Heading\n\nA short answer."],
    ["over 16 KB", `# Heading\n\n${"A long paragraph ".repeat(1100)}`],
    ["over 200 lines", `# Heading\n\n${lines(201)}`],
    ["code and math", "# Heading\n\n```js\nconst x = 1;\n```\n\n$$\nx^2\n$$"],
  ])("keeps %s Markdown and its leading DOM node when streaming settles", (_name, markdown) => {
    const { container, rerender } = render(<MarkdownViewer mode="streaming">{markdown}</MarkdownViewer>);
    const heading = container.querySelector("h1");
    const html = container.innerHTML;
    expect(heading?.textContent).toBe("Heading");
    expect(container.querySelector('[data-streaming="plain"]')).toBeNull();
    rerender(<MarkdownViewer mode="final">{markdown}</MarkdownViewer>);
    expect(container.querySelector("h1")).toBe(heading);
    expect(container.innerHTML).toBe(html);
  });

  it("continues batching appended content over consecutive intervals", () => {
    vi.useFakeTimers();
    const initial = `# Heading\n\n${"word ".repeat(4000)}`;
    const { container, rerender } = render(<MarkdownViewer mode="streaming">{initial}</MarkdownViewer>);
    rerender(<MarkdownViewer mode="streaming">{`${initial} first`}</MarkdownViewer>);
    act(() => vi.advanceTimersByTime(250));
    rerender(<MarkdownViewer mode="streaming">{`${initial} first second`}</MarkdownViewer>);
    act(() => vi.advanceTimersByTime(250));
    expect(renderPipeline).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("first second");

    rerender(<MarkdownViewer mode="streaming">{`${initial} first second third`}</MarkdownViewer>);
    act(() => vi.advanceTimersByTime(250));
    rerender(<MarkdownViewer mode="streaming">{`${initial} first second third fourth`}</MarkdownViewer>);
    act(() => vi.advanceTimersByTime(250));
    expect(renderPipeline).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain("first second third fourth");
  });

  it("cancels a pending frame and switches to timed batching when crossing the budget", () => {
    vi.useFakeTimers();
    const requestFrame = vi.fn(() => 42);
    const cancelFrame = vi.fn();
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", cancelFrame);
    const initial = "Short answer";
    const long = `${"word ".repeat(4000)} latest`;
    const { container, rerender } = render(<MarkdownViewer mode="streaming">{initial}</MarkdownViewer>);
    rerender(<MarkdownViewer mode="streaming">{`${initial} pending`}</MarkdownViewer>);
    expect(requestFrame).toHaveBeenCalledTimes(1);
    rerender(<MarkdownViewer mode="streaming">{long}</MarkdownViewer>);
    expect(cancelFrame).toHaveBeenCalledWith(42);
    expect(container.textContent).toContain(initial);
    expect(renderPipeline).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(500));
    expect(container.textContent).toContain("latest");
    expect(renderPipeline).toHaveBeenCalledTimes(2);
  });

  it("batches long streaming updates and flushes the latest content immediately on final", () => {
    vi.useFakeTimers();
    const initial = `# Heading\n\n${"word ".repeat(4000)}`;
    const { container, rerender } = render(<MarkdownViewer mode="streaming">{initial}</MarkdownViewer>);
    expect(renderPipeline).toHaveBeenCalledTimes(1);
    rerender(<MarkdownViewer mode="streaming">{`${initial} first`}</MarkdownViewer>);
    rerender(<MarkdownViewer mode="streaming">{`${initial} second`}</MarkdownViewer>);
    expect(renderPipeline).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(499));
    expect(renderPipeline).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1));
    expect(renderPipeline).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("second");
    rerender(<MarkdownViewer mode="streaming">{`${initial} final`}</MarkdownViewer>);
    rerender(<MarkdownViewer mode="final">{`${initial} final`}</MarkdownViewer>);
    expect(container.textContent).toContain("final");
    const calls = renderPipeline.mock.calls.length;
    act(() => vi.runAllTimers());
    expect(renderPipeline).toHaveBeenCalledTimes(calls);
  });
});
