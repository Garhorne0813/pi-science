import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18nReady } from "../../i18n";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { RunsToolbar } from "./RunsToolbar";

// Importing the date formatter also brings up the i18n instance; wait for its
// locale bundle so useTranslation renders instead of suspending.
await i18nReady;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const props = { search: "", kind: "", status: "", from: "", to: "" };

it("shows typing immediately and commits only the final search after 300ms", () => {
  const onChange = vi.fn();
  render(
    <AstryxTestWrapper>
      <RunsToolbar {...props} onChange={onChange} onClear={vi.fn()} />
    </AstryxTestWrapper>,
  );
  const input = screen.getByRole("textbox");
  for (const value of ["r", "re", "result.csv"]) {
    fireEvent.change(input, { target: { value } });
    act(() => vi.advanceTimersByTime(100));
  }
  expect(input).toHaveValue("result.csv");
  expect(onChange).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(200));
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ search: "result.csv" }, true);
});

it("cancels pending edits when the URL changes or the toolbar unmounts", () => {
  const onChange = vi.fn();
  const view = render(
    <AstryxTestWrapper>
      <RunsToolbar {...props} onChange={onChange} onClear={vi.fn()} />
    </AstryxTestWrapper>,
  );
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "pending" } });
  view.rerender(
    <AstryxTestWrapper>
      <RunsToolbar {...props} search="restored" onChange={onChange} onClear={vi.fn()} />
    </AstryxTestWrapper>,
  );
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByRole("textbox")).toHaveValue("restored");
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "abandoned" } });
  view.unmount();
  act(() => vi.advanceTimersByTime(300));
  expect(onChange).not.toHaveBeenCalled();
});

it("clear cancels a pending edit instead of restoring it later", () => {
  const onChange = vi.fn();
  const onClear = vi.fn();
  render(
    <AstryxTestWrapper>
      <RunsToolbar {...props} onChange={onChange} onClear={onClear} />
    </AstryxTestWrapper>,
  );
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "pending" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByRole("textbox")).toHaveValue("");
  expect(onClear).toHaveBeenCalledOnce();
  expect(onChange).not.toHaveBeenCalled();
});

it("applies quick time-window presets inside the time range popover", () => {
  const onChange = vi.fn();
  vi.setSystemTime(new Date("2026-08-15T12:00:00.000Z"));
  render(
    <AstryxTestWrapper>
      <RunsToolbar {...props} onChange={onChange} onClear={vi.fn()} />
    </AstryxTestWrapper>,
  );
  const trigger = screen.getByRole("button", { name: "Time range" });
  fireEvent.pointerDown(trigger);
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "Last 1h" }));
  expect(onChange).toHaveBeenCalledWith({
    from: "2026-08-15T11:00:00.000Z",
    to: null,
  });
});
