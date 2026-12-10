import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import i18n from "../../i18n";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { queryClient } from "../../lib/client/query-client";
import { workspaceFiles, workspaceFilesKey } from "../../lib/workspace";
import { pinnedFileInspector } from "../../lib/artifacts";
import { FeedbackContext } from "../feedback/feedback-context";
import { WorkspaceCommandPalette } from "./WorkspaceCommandPalette";
import { useCommandPaletteShortcut } from "./useCommandPaletteShortcut";

const toast = vi.fn();

vi.mock("../../lib/artifacts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/artifacts")>();
  return {
    ...actual,
    pinnedFileInspector: vi.fn(async (path: string, filename = path, root = "workspace" as const, cwd?: string) => ({
      variant: "file" as const,
      path,
      filename,
      root,
      cwd,
      content: "file-body",
      language: "plaintext",
    })),
  };
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="palette-location">{location.pathname}</output>;
}

function Harness({ cwd = "/proj" }: { cwd?: string | null }) {
  const { open, hasOpened, openPalette, setPaletteOpen } = useCommandPaletteShortcut();
  return (
    <div>
      <button type="button" onClick={openPalette}>Trigger</button>
      <LocationProbe />
      {hasOpened && (
        <WorkspaceCommandPalette isOpen={open} onOpenChange={setPaletteOpen} cwd={cwd} />
      )}
    </div>
  );
}

function renderHarness(cwd: string | null = "/proj") {
  return render(
    <QueryClientProvider client={queryClient}>
      <AstryxTestWrapper>
        <MemoryRouter initialEntries={[cwd ? `/workspace/${encodeURIComponent(cwd)}` : "/"]}>
          <FeedbackContext.Provider value={{ toast, confirm: async () => true }}>
            <Harness cwd={cwd} />
          </FeedbackContext.Provider>
        </MemoryRouter>
      </AstryxTestWrapper>
    </QueryClientProvider>,
  );
}

function rerenderHarness(view: ReturnType<typeof render>, cwd: string | null = "/proj") {
  view.rerender(
    <QueryClientProvider client={queryClient}>
      <AstryxTestWrapper>
        <MemoryRouter initialEntries={[`/workspace/${encodeURIComponent("/proj")}`]}>
          <FeedbackContext.Provider value={{ toast, confirm: async () => true }}>
            <Harness cwd={cwd} />
          </FeedbackContext.Provider>
        </MemoryRouter>
      </AstryxTestWrapper>
    </QueryClientProvider>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  toast.mockClear();
  queryClient.clear();
  useUiStore.setState({
    theme: "light",
    locale: "en",
    settingsOpen: false,
    inspectorOpen: false,
    inspectorData: null,
    inspectorTabs: [],
    activeInspectorTabId: null,
    fileTreeOpen: false,
  });
  useRuntimeStore.setState({
    cwd: "/proj",
    sessions: [
      { id: "s1", name: "RNA-seq pipeline", updated_at: "2026-01-01T00:00:00Z" } as never,
    ],
    activeSessionId: "s1",
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WorkspaceCommandPalette", () => {
  it("opens and toggles with Cmd+K and Ctrl+K, ignoring IME composition", async () => {
    renderHarness();

    const imeComposing = new KeyboardEvent("keydown", { key: "k", metaKey: true, cancelable: true });
    Object.defineProperty(imeComposing, "isComposing", { value: true });
    act(() => { window.dispatchEvent(imeComposing); });
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();

    const ime229 = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, keyCode: 229, cancelable: true });
    act(() => { window.dispatchEvent(ime229); });
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(dialog).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());
  });

  it("renders Sessions, Files, Settings, and Navigation groups and restores focus on Escape", async () => {
    queryClient.setQueryData([...workspaceFilesKey("/proj", "directory", ""), "entries"], {
      entries: [{ name: "notes.md", path: "notes.md", isDir: false }],
    });
    renderHarness();

    const trigger = screen.getByRole("button", { name: "Trigger" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    await waitFor(() => {
      expect(within(dialog).getAllByText("Research history").length).toBeGreaterThan(0);
      expect(within(dialog).getAllByText("Files").length).toBeGreaterThan(0);
      expect(within(dialog).getAllByText("Settings").length).toBeGreaterThan(0);
      expect(within(dialog).getAllByText("Navigation").length).toBeGreaterThan(0);
      expect(within(dialog).getByRole("option", { name: /RNA-seq pipeline/ })).toBeInTheDocument();
      expect(within(dialog).getByRole("option", { name: /notes\.md/ })).toBeInTheDocument();
      expect(within(dialog).getByRole("option", { name: "Research tools" })).toBeInTheDocument();
    });

    fireEvent.keyDown(document.activeElement ?? dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("searches workspace files asynchronously and opens the selected file on Enter", async () => {
    const searchSpy = vi.spyOn(workspaceFiles, "search").mockResolvedValue([
      { name: "spectrum.csv", path: "data/spectrum.csv", isDir: false },
    ]);
    renderHarness();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox", { name: "Search research, files, commands, and settings" });

    fireEvent.change(input, { target: { value: "spectrum" } });

    const option = await within(dialog).findByRole("option", { name: /spectrum\.csv/ });
    expect(searchSpy).toHaveBeenCalledWith("/proj", "spectrum", expect.any(AbortSignal));
    expect(option).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());
    await waitFor(() => {
      expect(pinnedFileInspector).toHaveBeenCalledWith("data/spectrum.csv", "spectrum.csv", undefined, "/proj");
      expect(useUiStore.getState().inspectorOpen).toBe(true);
      expect(useUiStore.getState().inspectorData?.variant).toBe("file");
    });
  });

  it("navigates and toggles theme from matching commands", async () => {
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");

    fireEvent.change(input, { target: { value: "Dark" } });
    fireEvent.click(await within(dialog).findByRole("option", { name: /Appearance: Dark/ }));
    expect(useUiStore.getState().theme).toBe("dark");

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const secondDialog = await screen.findByRole("dialog", { name: "Command palette" });
    const secondInput = within(secondDialog).getByRole("combobox");
    fireEvent.change(secondInput, { target: { value: "All executions" } });
    fireEvent.click(await within(secondDialog).findByRole("option", { name: "All executions" }));
    expect(screen.getByTestId("palette-location")).toHaveTextContent("/workspace/%2Fproj/runs");

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const toolsDialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(toolsDialog).getByRole("combobox"), { target: { value: "Research tools" } });
    fireEvent.click(await within(toolsDialog).findByRole("option", { name: "Research tools" }));
    expect(screen.getByTestId("palette-location")).toHaveTextContent("/workspace/%2Fproj/tools");
  });

  it("refreshes cached file commands when the workspace directory cache changes", async () => {
    const entriesKey = [...workspaceFilesKey("/proj", "directory", ""), "entries"];
    queryClient.setQueryData(entriesKey, {
      entries: [{ name: "alpha.md", path: "alpha.md", isDir: false }],
    });
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    expect(await within(dialog).findByRole("option", { name: /alpha\.md/ })).toBeInTheDocument();

    act(() => {
      queryClient.setQueryData(entriesKey, {
        entries: [
          { name: "alpha.md", path: "alpha.md", isDir: false },
          { name: "zeta.md", path: "zeta.md", isDir: false },
        ],
      });
    });

    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "zeta" } });
    expect(await within(dialog).findByRole("option", { name: /zeta\.md/ })).toBeInTheDocument();
  });

  it("loads older research from the footer and exposes matches beyond loaded pages", async () => {
    const loadMoreSessions = vi.fn(async () => {
      useRuntimeStore.setState({
        sessions: [{ id: "old", cwd: "/proj", name: "Older study", updated_at: "2026-01-01T00:00:00Z" }],
        sessionsHasMore: false,
      });
      return 1;
    });
    useRuntimeStore.setState({ sessions: [], sessionsHasMore: true, loadMoreSessions });
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");
    fireEvent.change(input, { target: { value: "Older study" } });
    expect(within(dialog).queryByRole("option", { name: /Older study/ })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Search older research history" }));
    expect(loadMoreSessions).toHaveBeenCalledTimes(1);
    expect(await within(dialog).findByRole("option", { name: /Older study/ })).toBeInTheDocument();
  });

  it("keeps the palette list and reports a failed history load", async () => {
    const loadMoreSessions = vi.fn(async () => { throw new Error("History unavailable"); });
    useRuntimeStore.setState({
      cwd: "/proj",
      sessions: [{ id: "current", cwd: "/proj", name: "Current study", updated_at: "2026-01-01T00:00:00Z" }],
      sessionsHasMore: true,
      loadMoreSessions,
    });
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Search older research history" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("History unavailable", "error"));
    expect(within(dialog).getByRole("option", { name: /Current study/ })).toBeInTheDocument();
  });

  it("searches every loaded session of the workspace while recommending only eight", async () => {
    useRuntimeStore.setState({
      cwd: "/proj",
      sessions: Array.from({ length: 10 }, (_, index) => ({
        id: `s${index}`,
        name: `Project session ${index}`,
        updated_at: "2026-01-01T00:00:00Z",
      })) as never,
    });
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");

    expect(within(dialog).getByRole("option", { name: /Project session 7/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole("option", { name: /Project session 8/ })).toBeNull();

    fireEvent.change(input, { target: { value: "Project session 9" } });
    expect(await within(dialog).findByRole("option", { name: /Project session 9/ })).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "s9" } });
    expect(await within(dialog).findByRole("option", { name: /Project session 9/ })).toBeInTheDocument();

    act(() => {
      useRuntimeStore.setState({ cwd: "/other" });
    });
    fireEvent.change(input, { target: { value: "Project session 9" } });
    await waitFor(() => {
      expect(within(dialog).queryByRole("option", { name: /Project session 9/ })).toBeNull();
    });
  });

  it("drops a stale search rejection that arrives after newer results", async () => {
    const staleSearch = deferred<{ name: string; path: string; isDir: boolean }[]>();
    vi.spyOn(workspaceFiles, "search").mockImplementation((_cwd, query) =>
      query === "alpha"
        ? staleSearch.promise
        : Promise.resolve([{ name: "beta.csv", path: "beta.csv", isDir: false }]),
    );
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");

    fireEvent.change(input, { target: { value: "alpha" } });
    fireEvent.change(input, { target: { value: "beta" } });
    expect(await within(dialog).findByRole("option", { name: /beta\.csv/ })).toBeInTheDocument();

    await act(async () => {
      staleSearch.reject(new Error("aborted"));
      await Promise.resolve();
    });

    fireEvent.click(within(dialog).getByRole("option", { name: /beta\.csv/ }));
    await waitFor(() => {
      expect(pinnedFileInspector).toHaveBeenCalledWith("beta.csv", "beta.csv", undefined, "/proj");
    });
  });

  it("discards an inspector result that resolves after the workspace changes", async () => {
    const pendingInspector = deferred<unknown>();
    vi.mocked(pinnedFileInspector).mockImplementationOnce(() => pendingInspector.promise as never);
    const entriesKey = [...workspaceFilesKey("/proj", "directory", ""), "entries"];
    queryClient.setQueryData(entriesKey, {
      entries: [{ name: "notes.md", path: "notes.md", isDir: false }],
    });
    const view = renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /notes\.md/ }));

    rerenderHarness(view, "/other");

    await act(async () => {
      pendingInspector.resolve({
        variant: "file",
        path: "notes.md",
        filename: "notes.md",
        root: "workspace",
        cwd: "/proj",
        content: "file-body",
        language: "plaintext",
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toast).not.toHaveBeenCalled();
    });
    expect(useUiStore.getState().inspectorData).toBeNull();
  });

  it("drops inspector results whose workspace never came back", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<unknown>>>();
    vi.mocked(pinnedFileInspector).mockImplementation((path: string) => {
      const request = deferred<unknown>();
      pending.set(path, request);
      return request.promise as never;
    });
    queryClient.setQueryData([...workspaceFilesKey("/proj", "directory", ""), "entries"], {
      entries: [
        { name: "alpha.csv", path: "alpha.csv", isDir: false },
        { name: "beta.csv", path: "beta.csv", isDir: false },
      ],
    });
    const view = renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const first = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(first).findByRole("option", { name: /alpha\.csv/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const second = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(second).findByRole("option", { name: /beta\.csv/ }));

    rerenderHarness(view, "/other");

    await act(async () => {
      pending.get("alpha.csv")?.resolve({
        variant: "file", path: "alpha.csv", filename: "alpha.csv", root: "workspace",
        cwd: "/proj", content: "file-body", language: "plaintext",
      });
      pending.get("beta.csv")?.resolve({
        variant: "file", path: "beta.csv", filename: "beta.csv", root: "workspace",
        cwd: "/proj", content: "file-body", language: "plaintext",
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toast).not.toHaveBeenCalled();
    });
    expect(useUiStore.getState().inspectorData).toBeNull();
  });

  it("a directory reveal discards a file open that is still in flight", async () => {
    const pendingInspector = deferred<unknown>();
    vi.mocked(pinnedFileInspector).mockImplementationOnce(() => pendingInspector.promise as never);
    const entriesKey = [...workspaceFilesKey("/proj", "directory", ""), "entries"];
    queryClient.setQueryData(entriesKey, {
      entries: [
        { name: "data", path: "data", isDir: true },
        { name: "notes.md", path: "notes.md", isDir: false },
      ],
    });
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const firstDialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(firstDialog).findByRole("option", { name: /notes\.md/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const secondDialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(secondDialog).findByRole("option", { name: /data/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull());

    await act(async () => {
      pendingInspector.resolve({
        variant: "file",
        path: "notes.md",
        filename: "notes.md",
        root: "workspace",
        cwd: "/proj",
        content: "file-body",
        language: "plaintext",
      });
      await Promise.resolve();
    });

    // The directory branch may open the panel itself; the stale file must not
    // publish its content there.
    expect(useUiStore.getState().inspectorData).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it("drops an inspector result after the workspace returns to the same cwd (A → B → A)", async () => {
    const pendingInspector = deferred<unknown>();
    vi.mocked(pinnedFileInspector).mockImplementationOnce(() => pendingInspector.promise as never);
    queryClient.setQueryData([...workspaceFilesKey("/proj", "directory", ""), "entries"], {
      entries: [{ name: "notes.md", path: "notes.md", isDir: false }],
    });
    const view = renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.click(await within(dialog).findByRole("option", { name: /notes\.md/ }));

    rerenderHarness(view, "/other");
    rerenderHarness(view, "/proj");

    await act(async () => {
      pendingInspector.resolve({
        variant: "file",
        path: "notes.md",
        filename: "notes.md",
        root: "workspace",
        cwd: "/proj",
        content: "file-body",
        language: "plaintext",
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toast).not.toHaveBeenCalled();
    });
    expect(useUiStore.getState().inspectorData).toBeNull();
  });

  it("renders local command and session matches immediately while remote file search is still pending (S4.4)", async () => {
    const pendingRemote = deferred<{ name: string; path: string; isDir: boolean }[]>();
    vi.spyOn(workspaceFiles, "search").mockImplementation(() => pendingRemote.promise);
    useRuntimeStore.setState({
      cwd: "/proj",
      sessions: Array.from({ length: 10 }, (_, index) => ({
        id: `s${index}`,
        name: `Project session ${index}`,
        updated_at: "2026-01-01T00:00:00Z",
      })) as never,
    });
    renderHarness();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");

    // Local keyword/session match appears immediately even though workspaceFiles.search
    // has not settled yet.
    fireEvent.change(input, { target: { value: "s9" } });
    expect(await within(dialog).findByRole("option", { name: /Project session 9/ })).toBeInTheDocument();

    // When remote search later resolves for the same query, remote file matches merge in
    // alongside the local results and remain selectable.
    await act(async () => {
      pendingRemote.resolve([{ name: "s9-report.csv", path: "runs/s9-report.csv", isDir: false }]);
      await Promise.resolve();
    });
    expect(await within(dialog).findByRole("option", { name: /s9-report\.csv/ })).toBeInTheDocument();
    expect(within(dialog).getByRole("option", { name: /Project session 9/ })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("option", { name: /s9-report\.csv/ }));
    await waitFor(() => {
      expect(pinnedFileInspector).toHaveBeenCalledWith("runs/s9-report.csv", "s9-report.csv", undefined, "/proj");
    });
  });

  it("cancels pending query B and revalidates A when returning A -> B (pending) -> A", async () => {
    let alphaCalls = 0;
    const pendingBeta = deferred<{ name: string; path: string; isDir: boolean }[]>();
    let betaSignal: AbortSignal | undefined;

    vi.spyOn(workspaceFiles, "search").mockImplementation((_cwd, query, signal) => {
      if (query === "alpha") {
        alphaCalls += 1;
        return Promise.resolve([
          alphaCalls === 1
            ? { name: "alpha-v1.csv", path: "data/alpha-v1.csv", isDir: false }
            : { name: "alpha-v2.csv", path: "data/alpha-v2.csv", isDir: false },
        ]);
      }
      if (query === "beta") {
        betaSignal = signal;
        return pendingBeta.promise;
      }
      return Promise.resolve([]);
    });

    renderHarness();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");

    // 1. A resolves with alpha-v1.csv
    fireEvent.change(input, { target: { value: "alpha" } });
    expect(await within(dialog).findByRole("option", { name: /alpha-v1\.csv/ })).toBeInTheDocument();

    // 2. Switch to B while B stays pending
    fireEvent.change(input, { target: { value: "beta" } });
    await waitFor(() => expect(betaSignal).toBeDefined());
    expect(betaSignal?.aborted).toBe(false);

    // 3. Return to A: must abort pending B AND revalidate A freshly
    fireEvent.change(input, { target: { value: "alpha" } });
    expect(betaSignal?.aborted).toBe(true);
    expect(await within(dialog).findByRole("option", { name: /alpha-v2\.csv/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole("option", { name: /alpha-v1\.csv/ })).toBeNull();

    // 4. Late resolution of stale B must be completely discarded
    await act(async () => {
      pendingBeta.resolve([{ name: "stale-beta.csv", path: "data/stale-beta.csv", isDir: false }]);
      await Promise.resolve();
    });
    expect(within(dialog).queryByRole("option", { name: /stale-beta\.csv/ })).toBeNull();
    expect(within(dialog).getByRole("option", { name: /alpha-v2\.csv/ })).toBeInTheDocument();
  });

  it("revalidates remote search results when workspace files change while the palette stays open", async () => {
    let filesOnDisk = [{ name: "report-old.csv", path: "runs/report-old.csv", isDir: false }];
    const searchSpy = vi.spyOn(workspaceFiles, "search").mockImplementation(async () => filesOnDisk);
    const entriesKey = [...workspaceFilesKey("/proj", "directory", ""), "entries"];
    queryClient.setQueryData(entriesKey, { entries: [{ name: "README.md", path: "README.md", isDir: false }] });

    renderHarness();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const input = within(dialog).getByRole("combobox");

    fireEvent.change(input, { target: { value: "report" } });
    expect(await within(dialog).findByRole("option", { name: /report-old\.csv/ })).toBeInTheDocument();

    // Background task replaces report-old.csv with report-new.csv and updates directory cache.
    filesOnDisk = [{ name: "report-new.csv", path: "runs/report-new.csv", isDir: false }];
    act(() => {
      queryClient.setQueryData(entriesKey, {
        entries: [
          { name: "README.md", path: "README.md", isDir: false },
          { name: "runs", path: "runs", isDir: true },
        ],
      });
    });

    expect(await within(dialog).findByRole("option", { name: /report-new\.csv/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole("option", { name: /report-old\.csv/ })).toBeNull();
    expect(searchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
