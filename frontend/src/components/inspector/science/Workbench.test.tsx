// @vitest-environment jsdom
import { act, render, waitFor, cleanup, fireEvent, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, it, vi, expect } from "vitest";
import { inspectorTabId, useUiStore } from "@/lib/ui/store";
import ScientificWorkbench from "./Workbench";
import { boundedCapture } from "./WebGLSlot";
import { ViewerHost } from "./ViewerHost";
import { apiRequest } from "@/lib/client/api";
import { request } from "@/lib/client/http";
vi.mock("@/lib/client/http", () => ({ request: vi.fn() }));
vi.mock("@/lib/client/api", () => ({ apiRequest: vi.fn(async () => []), ApiError: Error }));
vi.mock("../TableView", () => ({ TableView: () => <div data-testid="table-view" /> }));
vi.mock("./data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./data")>();
  return { ...actual, readBytes: vi.fn(actual.readBytes) };
});
import { readBytes } from "./data";
afterEach(cleanup);
it("registers unsaved workbench edits for tab close and close all", async () => {
  const data = {
    variant: "workbench" as const,
    title: "test",
    token: "one",
    cwd: "project",
    path: "demo.csv",
    sha256: "a".repeat(64),
  };
  const id = inspectorTabId(data),
    state = useUiStore.getState;
  state().openInspector(data);
  render(<ScientificWorkbench data={data} tabId={id} />);
  await waitFor(() => expect(state().inspectorEdits[id]?.dirty).toBe(true));
  act(() => state().closeInspectorTab(id));
  expect(state().inspectorCloseRequest?.ids).toContain(id);
  await act(() => state().resolveInspectorClose("cancel"));
  act(() => state().closeAllInspectorTabs());
  expect(state().inspectorCloseRequest?.ids).toContain(id);
  await act(() => state().resolveInspectorClose("discard"));
  expect(state().inspectorTabs).toHaveLength(0);
});
it("does not fetch over supplied preview text", () => {
  vi.mocked(request).mockClear();
  render(<ViewerHost kind="table" filename="demo.csv" url="/unavailable" text="a,b" />);
  expect(request).not.toHaveBeenCalled();
});
it("retries the initial board load after StrictMode replays effects", async () => {
  const id = crypto.randomUUID();
  const panels = [
    {
      id: crypto.randomUUID(),
      source: { path: "demo.csv", sha256: "a".repeat(64), binding: "artifact" },
      viewerId: "science.table",
      settingsVersion: 1,
    },
  ];
  const api = vi.mocked(apiRequest);
  const read = vi.mocked(readBytes);
  read.mockResolvedValue(new TextEncoder().encode("value\n1").buffer);
  let resolveFirst!: (value: unknown) => void;
  let boardReads = 0;
  api.mockImplementation(async (url) => {
    if (!url.includes(id)) return [];
    boardReads++;
    if (boardReads === 1) {
      return await new Promise((resolve) => {
        resolveFirst = resolve;
      });
    }
    return {
      id,
      revision: 1,
      spec: { title: "strict mode board", template: "auto", panels },
    };
  });
  const data = {
    variant: "workbench" as const,
    title: "test",
    token: "strict-mode-load",
    cwd: "project",
    boardId: id,
  };
  try {
    const view = render(
      <StrictMode>
        <ScientificWorkbench data={data} />
      </StrictMode>,
    );
    await waitFor(() => expect(resolveFirst).toBeTypeOf("function"));
    await act(async () => {
      resolveFirst({
        id,
        revision: 1,
        spec: { title: "stale strict mode response", template: "auto", panels },
      });
    });
    await view.findByDisplayValue("strict mode board");
    expect(boardReads).toBeGreaterThanOrEqual(2);
    expect(within(view.container).queryByRole("alert")).toBeNull();
  } finally {
    cleanup();
    api.mockReset();
    read.mockReset();
  }
});

it("refreshes clean boards on focus and protects drafts from remote revisions", async () => {
  const id = crypto.randomUUID(),
    panelId = crypto.randomUUID();
  let revision = 1;
  const api = vi.mocked(apiRequest);
  api.mockImplementation(async (url) => {
    const title = "revision " + revision;
    if (url.includes(id))
      return {
        id,
        revision,
        spec: {
          title,
          template: "auto",
          panels: [
            {
              id: panelId,
              source: { path: "demo.csv", sha256: "a".repeat(64), binding: "artifact" },
              viewerId: "science.table",
              settingsVersion: 1,
            },
          ],
        },
      };
    return [{ id, title, revision }];
  });
  const view = render(
    <ScientificWorkbench
      data={{ variant: "workbench", title: "test", token: "open", cwd: "project", boardId: id }}
    />,
  );
  await view.findByDisplayValue("revision 1");
  revision++;
  fireEvent.focus(window);
  const input = await view.findByDisplayValue("revision 2");
  fireEvent.change(input, { target: { value: "draft" } });
  revision++;
  fireEvent.focus(window);
  await within(view.container).findByRole("alert");
  expect(view.getByDisplayValue("draft")).toBeTruthy();
  api.mockReset();
});

it("releases a slot even if a frame capture fails or never completes", async () => {
  vi.useFakeTimers();
  try {
    const stalled = boundedCapture(new Promise<string>(() => {}));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await stalled).toBe("");
    expect(await boundedCapture(Promise.reject(new Error("GPU")))).toBe("");
    expect(await boundedCapture(Promise.resolve("next"))).toBe("next");
  } finally {
    vi.useRealTimers();
  }
});
it("rejects oversized supplied text without a request", () => {
  vi.mocked(request).mockClear();
  const view = render(
    <ViewerHost
      kind="table"
      text={"a".repeat(32 * 1024 * 1024 + 1)}
      filename="demo.csv"
      url="/unused"
    />,
  );
  expect(within(view.container).getByRole("alert")).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

it("evicts large hidden tabs, keeps the draft and saves a corrected table binding", async () => {
  const id = crypto.randomUUID(),
    panelId = crypto.randomUUID(),
    hash = "a".repeat(64);
  const data = {
    variant: "workbench" as const,
    title: "test",
    token: "load",
    boardId: id,
    cwd: "project",
  };
  const tabId = inspectorTabId(data),
    state = useUiStore.getState;
  state().openInspector(data);
  const api = vi.mocked(apiRequest),
    read = vi.mocked(readBytes);
  let spec = {
    title: "saved",
    template: "auto",
    panels: [
      {
        id: panelId,
        source: { path: "scores.csv", binding: "snapshot", sha256: hash },
        viewerId: "science.table",
        settingsVersion: 1,
        column: "pos",
        anchorSha256: "b".repeat(64),
        tableSha256: "c".repeat(64),
      },
    ],
  };
  let revision = 1;
  api.mockImplementation(async (url, opts) => {
    if (opts?.method === "POST") {
      spec = JSON.parse(String(opts.body)).spec;
      return { id, revision: ++revision, spec };
    }
    return url.includes(id) ? { id, revision, spec } : [{ id, title: spec.title, revision }];
  });
  read.mockImplementation(async (url, _signal, _kind, observe) => {
    observe?.(url, hash, null, (revision === 1 ? 9 : 5) * 1024 * 1024);
    return new TextEncoder().encode("pos\n1").buffer;
  });
  try {
    const board = (visible: boolean) => (
      <ScientificWorkbench tabId={tabId} data={data} visible={visible} />
    );
    const view = render(board(true));
    await view.findByTestId("table-view");
    await waitFor(() => expect(state().inspectorEdits[tabId]?.dirty).toBe(true));
    view.rerender(board(false));
    await waitFor(() => expect(view.queryByTestId("table-view")).toBeNull());
    expect(state().inspectorEdits[tabId]?.dirty).toBe(true);
    view.rerender(board(true));
    await view.findByTestId("table-view");
    await act(async () => {
      expect(await state().inspectorEdits[tabId]!.save()).toBe(true);
    });
    expect(spec.panels[0]).not.toHaveProperty("anchorSha256");
    expect(spec.panels[0]).not.toHaveProperty("tableSha256");
    expect(state().inspectorEdits[tabId]?.dirty).toBe(false);
    expect(read).toHaveBeenCalledWith(
      expect.stringContaining("revision=2"),
      expect.anything(),
      "text",
      expect.anything(),
    );
    await view.findByTestId("table-view");
    view.rerender(board(false));
    expect(view.getByTestId("table-view")).toBeTruthy();
  } finally {
    cleanup();
    state().closeInspectorTab(tabId);
    api.mockReset();
    read.mockReset();
  }
});

it("accepts the committed save response without re-reading a newer board", async () => {
  const id = crypto.randomUUID();
  const panel = { id: crypto.randomUUID(), source: { path: "scores.csv", binding: "artifact", sha256: "a".repeat(64) },
    viewerId: "science.table", settingsVersion: 1 };
  const api = vi.mocked(apiRequest);
  let committed = false;
  const spec = { title: "original", template: "auto", panels: [panel] };
  api.mockImplementation(async (url, options) => {
    if (options?.method === "POST") {
      committed = true;
      return { id, revision: 2, spec: JSON.parse(String(options.body)).spec };
    }
    if (url.includes(id)) {
      if (committed) throw new Error("Unexpected GET after commit");
      return { id, revision: 1, spec };
    }
    return [{ id, revision: committed ? 2 : 1, title: "original" }];
  });
  const data = { variant: "workbench" as const, title: "test", token: "saved", boardId: id, cwd: "project" };
  const tabId = inspectorTabId(data);
  useUiStore.getState().openInspector(data);
  const view = render(<ScientificWorkbench data={data} tabId={tabId} />);
  const input = await view.findByDisplayValue("original");
  fireEvent.change(input, { target: { value: "updated" } });
  await act(async () => {
    expect(await useUiStore.getState().inspectorEdits[tabId]!.save()).toBe(true);
  });
  expect(view.getByDisplayValue("updated")).toBeTruthy();
  expect(useUiStore.getState().inspectorEdits[tabId]?.dirty).toBe(false);
  expect(api.mock.calls.filter(([url, options]) => url.includes(id) && options?.method !== "POST")).toHaveLength(1);
  cleanup();
  useUiStore.getState().closeInspectorTab(tabId);
  api.mockReset();
});
