import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ExecutionRecord } from "@pi-science/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { ExecutionLedger, compareDuration, durationMs } from "./ExecutionLedger";

function run(patch: Partial<ExecutionRecord> & { correlation?: { session_id?: string } }): ExecutionRecord {
  return {
    schema_version: 1,
    execution_id: "e1",
    kind: "kernel_cell",
    surface: "python",
    status: "succeeded",
    workspace_id: "w",
    created_at: "2026-11-13T00:00:00.000Z",
    producer: "test",
    correlation: {},
    request: {},
    runtime: {},
    result: {},
    files: { read: [], written: [] },
    artifacts: [],
    ...patch,
  } as unknown as ExecutionRecord;
}

const section = () => screen.getByRole("region", { name: "Execution ledger" });

const rowIndexOf = (executionId: string) => {
  const rows = within(section()).getAllByRole("row");
  return rows.findIndex((row) => within(row).queryByRole("checkbox", { name: `Select ${executionId}` }));
};

const isChecked = (executionId: string) =>
  (within(section()).getByRole("checkbox", { name: `Select ${executionId}` }) as HTMLInputElement).checked;

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

describe("durationMs", () => {
  const now = Date.parse("2026-11-13T00:00:20.000Z");

  it("measures in-flight runs by their elapsed time instead of Infinity", () => {
    const running = run({
      status: "running",
      started_at: "2026-11-13T00:00:05.000Z",
      ended_at: undefined,
    });
    expect(durationMs(running, now)).toBe(15_000);
    expect(Number.isFinite(durationMs(running, now))).toBe(true);
  });

  it("compares from the passed snapshot instead of a per-call wall clock", () => {
    const a = run({ status: "running", started_at: "2026-11-13T00:00:00.000Z", ended_at: undefined });
    const b = run({ status: "running", started_at: "2026-11-13T00:00:05.000Z", ended_at: undefined });
    const snapshot = Date.parse("2026-11-13T00:00:20.000Z");
    let tick = 0;
    const advancing = vi.spyOn(Date, "now").mockImplementation(() => (tick += 1_000));
    try {
      for (let index = 0; index < 50; index += 1) {
        expect(compareDuration(a, a, snapshot)).toBe(0);
        expect(compareDuration(a, b, snapshot)).toBe(5_000);
        expect(compareDuration(a, b, snapshot) + compareDuration(b, a, snapshot)).toBe(0);
      }
    } finally {
      advancing.mockRestore();
    }
  });

  it("returns finite durations for ended, invalid and unfinished runs", () => {
    expect(
      durationMs(
        run({ status: "succeeded", started_at: "2026-11-13T00:00:05.000Z", ended_at: "2026-11-13T00:00:08.000Z" }),
        now,
      ),
    ).toBe(3_000);
    expect(durationMs(run({ status: "succeeded", started_at: "not-a-date", ended_at: undefined }), now)).toBe(0);
    expect(durationMs(run({ status: "succeeded", ended_at: undefined }), now)).toBe(0);
    expect(durationMs(run({ status: "running", started_at: "2026-11-13T00:00:30.000Z", ended_at: undefined }), now)).toBe(0);
  });
});

describe("ExecutionLedger duration sorting", () => {
  it("orders in-flight runs by elapsed time and never renders Infinity or NaN", () => {
    const now = Date.now();
    const olderPending = run({
      execution_id: "e1",
      status: "pending",
      started_at: new Date(now - 20_000).toISOString(),
      ended_at: undefined,
    });
    const newerPending = run({
      execution_id: "e2",
      status: "running",
      started_at: new Date(now - 10_000).toISOString(),
      ended_at: undefined,
    });
    const finished = run({
      execution_id: "e3",
      status: "succeeded",
      started_at: new Date(now - 60_000).toISOString(),
      ended_at: new Date(now - 55_000).toISOString(),
    });

    render(
      <AstryxTestWrapper>
        <ExecutionLedger runs={[olderPending, newerPending, finished]} selectedId={null} onSelect={vi.fn()} />
      </AstryxTestWrapper>,
    );

    expect(within(section()).queryByText(/NaN|Infinity/)).toBeNull();
    fireEvent.click(within(section()).getByRole("button", { name: "Duration" }));

    const finishedIndex = rowIndexOf("e3");
    const newerIndex = rowIndexOf("e2");
    const olderIndex = rowIndexOf("e1");
    expect(finishedIndex).toBeGreaterThanOrEqual(0);
    expect(finishedIndex).toBeLessThan(newerIndex);
    expect(newerIndex).toBeLessThan(olderIndex);
  });
});

describe("ExecutionLedger grouped selection", () => {
  const groupARun = (id: string) =>
    run({
      execution_id: id,
      correlation: { session_id: "session-a" },
      started_at: "2026-11-13T00:00:00.000Z",
      ended_at: "2026-11-13T00:00:01.000Z",
    });
  const groupBRun = (id: string) =>
    run({
      execution_id: id,
      correlation: { session_id: "session-b" },
      started_at: "2026-11-13T00:00:00.000Z",
      ended_at: "2026-11-13T00:00:02.000Z",
    });

  const renderGrouped = () =>
    render(
      <AstryxTestWrapper>
        <ExecutionLedger
          runs={[groupARun("e1"), groupARun("e2"), groupBRun("e3")]}
          selectedId={null}
          onSelect={vi.fn()}
          groupBySession
          sessionTitles={{ "session-a": "Session A", "session-b": "Session B" }}
        />
      </AstryxTestWrapper>,
    );

  it("keeps selections from one group when another group is selected or cleared", () => {
    renderGrouped();

    fireEvent.click(within(section()).getByRole("checkbox", { name: "Select e1" }));
    expect(within(section()).getByText("1 selected")).toBeInTheDocument();

    const headerCheckboxes = within(section()).getAllByRole("checkbox", { name: "Select all rows" });
    expect(headerCheckboxes).toHaveLength(2);

    fireEvent.click(headerCheckboxes[1]);
    expect(within(section()).getByText("2 selected")).toBeInTheDocument();
    expect(isChecked("e1")).toBe(true);
    expect(isChecked("e3")).toBe(true);
    expect((headerCheckboxes[0] as HTMLInputElement).indeterminate).toBe(true);
    expect((headerCheckboxes[1] as HTMLInputElement).checked).toBe(true);

    fireEvent.click(headerCheckboxes[1]);
    expect(within(section()).getByText("1 selected")).toBeInTheDocument();
    expect(isChecked("e1")).toBe(true);
    expect(isChecked("e3")).toBe(false);
    expect((headerCheckboxes[1] as HTMLInputElement).checked).toBe(false);

    fireEvent.click(within(section()).getByRole("button", { name: "Clear selection" }));
    expect(within(section()).queryByText(/selected/)).toBeNull();
    expect(isChecked("e1")).toBe(false);
  });

  it("shows a partially selected group header and keeps other groups independent", () => {
    renderGrouped();

    const [sessionAHeader, sessionBHeader] = within(section()).getAllByRole("checkbox", {
      name: "Select all rows",
    });
    fireEvent.click(within(section()).getByRole("checkbox", { name: "Select e2" }));

    expect((sessionAHeader as HTMLInputElement).indeterminate).toBe(true);
    expect((sessionAHeader as HTMLInputElement).checked).toBe(false);
    expect((sessionBHeader as HTMLInputElement).indeterminate).toBe(false);
    expect((sessionBHeader as HTMLInputElement).checked).toBe(false);
  });
});
