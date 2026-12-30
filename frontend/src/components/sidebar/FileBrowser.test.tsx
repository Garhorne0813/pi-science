import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import i18n from "@/i18n";
import { ApiError, apiRequest } from "../../lib/client/api";
import { useFeedback } from "../feedback/feedback-context";
import type { FileListEntry } from "../../lib/workspace/workspace-files";
import { FileBrowser } from "./FileBrowser";

const virtualTree = vi.hoisted(() => ({
  windowSize: 0,
  deferScroll: false,
  finishScroll: undefined as (() => void) | undefined,
  scroll: vi.fn(),
}));
vi.mock("react-virtuoso", async () => {
  const { useImperativeHandle, useState } = await import("react");
  return {
    Virtuoso: <T,>({ data, itemContent, computeItemKey, ref }: {
      data: T[];
      computeItemKey: (index: number, item: T) => React.Key;
      itemContent: (index: number, item: T) => React.ReactNode;
      ref: React.Ref<{ scrollToIndex: (location: { index: number }) => void }>;
    }) => {
      const [{ start }, setWindow] = useState({ start: 0 });
      useImperativeHandle(ref, () => ({
        scrollToIndex(location) {
          virtualTree.scroll(location);
          if (virtualTree.deferScroll) virtualTree.finishScroll = () => setWindow({ start: Math.max(0, location.index - virtualTree.windowSize + 1) });
          else if (virtualTree.windowSize) setWindow({ start: location.index });
        },
      }), []);
      const visible = virtualTree.windowSize ? data.slice(start, start + virtualTree.windowSize) : data;
      return <>{visible.map((item, index) => {
        const rowIndex = start + index;
        return <div key={computeItemKey(rowIndex, item)}>{itemContent(rowIndex, item)}</div>;
      })}</>;
    },
  };
});

vi.mock("../../lib/client/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/client/api")>(),
  apiRequest: vi.fn(),
}));

const sidebarEntries = (names: string[]): FileListEntry[] => names.map((name) => ({
  name,
  path: name,
  isDir: true,
  size: 0,
  modified: 1,
}));

vi.mock("../../lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/workspace")>();
  return {
    ...actual,
    downloadWorkspaceFile: vi.fn(async () => undefined),
    workspaceFiles: {
      invalidate: vi.fn(),
      invalidateGitStatus: vi.fn(),
      sidebar: vi.fn(async () => sidebarEntries(["work", "reports"])),
      search: vi.fn(async () => []),
      gitStatus: vi.fn(async () => ({ repository: false, entries: {}, stats: {} })),
      directory: vi.fn(async (_cwd: string, subdir: string) => ({
        entries: subdir === "work" ? sidebarEntries(["data.csv"]) : sidebarEntries(["plot.png"]),
        breadcrumbs: [{ name: subdir, path: subdir }],
      })),
      refreshDirectory: vi.fn(),
      remove: vi.fn(async () => undefined),
      mkdir: vi.fn(async () => undefined),
      createFile: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      formatSize: actual.workspaceFiles.formatSize,
    },
  };
});

vi.mock("../../components/feedback/feedback-context", () => {
  // Stable refs: a fresh toast/confirm per render would change the identity
  // of FileBrowser's loadFiles callback and loop the refresh effect.
  const toast = vi.fn();
  const confirm = vi.fn(async () => true);
  return { useFeedback: () => ({ toast, confirm }) };
});

let files: ReturnType<typeof vi.mocked> & { sidebar: ReturnType<typeof vi.fn>; search: ReturnType<typeof vi.fn>; gitStatus: ReturnType<typeof vi.fn>; directory: ReturnType<typeof vi.fn>; invalidate: ReturnType<typeof vi.fn>; mkdir: ReturnType<typeof vi.fn>; createFile: ReturnType<typeof vi.fn>; rename: ReturnType<typeof vi.fn> };
let downloadFile: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  await i18n.changeLanguage("en");
  const { workspaceFiles, downloadWorkspaceFile } = await import("../../lib/workspace");
  files = workspaceFiles as never;
  downloadFile = downloadWorkspaceFile as unknown as ReturnType<typeof vi.fn>;
});

beforeEach(() => {
  useRuntimeStore.setState({ fileRevision: 0, cwd: "proj", activeSessionId: "s1" });
  useUiStore.setState({ inspectorOpen: false, inspectorData: null, sidebarFileBrowserHeight: 288, fileTreeReveal: null, workspaceReferences: [] });
  vi.clearAllMocks();
  files.sidebar.mockImplementation(async () => sidebarEntries(["work", "reports"]));
  files.search.mockImplementation(async () => []);
  files.gitStatus.mockImplementation(async () => ({ repository: false, entries: {}, stats: {} }));
  files.directory.mockImplementation(async (_cwd: string, subdir: string) => ({
    entries: subdir === "work" ? sidebarEntries(["data.csv"]) : sidebarEntries(["plot.png"]),
    breadcrumbs: [{ name: subdir, path: subdir }],
  }));
  // jsdom reports the tab as visible by default.
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("FileBrowser", () => {
  it("loads the complete root listing in page mode instead of the capped sidebar listing", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [{ name: "root.txt", path: "root.txt", isDir: false, size: 1, modified: 1 }],
      breadcrumbs: [],
    });

    render(<FileBrowser cwd="proj" embedded mode="page" />);

    await screen.findByRole("button", { name: "root.txt" });
    expect(files.directory).toHaveBeenCalledWith("proj", "", expect.any(AbortSignal));
    expect(files.sidebar).not.toHaveBeenCalled();
    expect(screen.getByRole("searchbox", { name: "Search files by name or type" })).toBeInTheDocument();
  });

  it("searches across paths and opens a file in the existing preview pane", async () => {
    files.directory.mockResolvedValueOnce({ entries: [], breadcrumbs: [] });
    files.search.mockResolvedValueOnce([
      { name: "report.csv", path: "results/final/report.csv", isDir: false, size: 12, modified: 1 },
    ]);
    render(<FileBrowser cwd="proj" embedded mode="page" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search files by name or type" }), { target: { value: "report" } });
    const result = await screen.findByRole("button", { name: /report\.csv.*results\/final/ });
    expect(files.search).toHaveBeenCalledWith("proj", "report", expect.any(AbortSignal));
    fireEvent.click(result);
    await vi.waitFor(() => expect(useUiStore.getState().inspectorData).toMatchObject({ path: "results/final/report.csv", cwd: "proj" }));
  });

  it("shows a retryable error for a failed search instead of an empty result", async () => {
    files.directory.mockResolvedValueOnce({ entries: [], breadcrumbs: [] });
    files.search.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([
      { name: "report.csv", path: "report.csv", isDir: false, size: 1, modified: 1 },
    ]);
    render(<FileBrowser cwd="proj" embedded mode="page" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search files by name or type" }), { target: { value: "report" } });
    expect(await screen.findByText("Unable to search files")).toBeInTheDocument();
    expect(screen.queryByText("No files to show")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /report\.csv/ })).toBeInTheDocument();
    expect(screen.queryByText("Unable to search files")).not.toBeInTheDocument();
  });

  it("separates an empty search result from an empty directory", async () => {
    files.directory.mockResolvedValueOnce({ entries: [], breadcrumbs: [] });
    files.search.mockResolvedValueOnce([]);
    render(<FileBrowser cwd="proj" embedded mode="page" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search files by name or type" }), { target: { value: "missing" } });
    expect(await screen.findByText("No matching files")).toBeInTheDocument();
    expect(screen.queryByText("No files to show")).not.toBeInTheDocument();
  });

  it("highlights the file currently shown in the preview pane", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [{ name: "active.md", path: "active.md", isDir: false, size: 1, modified: 1 }],
      breadcrumbs: [],
    });
    useUiStore.setState({
      inspectorOpen: true,
      inspectorData: { variant: "file", path: "active.md", filename: "active.md", cwd: "proj" },
    });

    render(<FileBrowser cwd="proj" embedded mode="page" />);

    expect(await screen.findByRole("button", { name: "active.md" })).toHaveAttribute("aria-current", "true");
  });

  it("keeps folders but filters ordinary files on the notebook route", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [
        { name: "folder", path: "folder", isDir: true, size: 0, modified: 1 },
        { name: "analysis.ipynb", path: "analysis.ipynb", isDir: false, size: 1, modified: 1 },
        { name: "notes.md", path: "notes.md", isDir: false, size: 1, modified: 1 },
      ],
      breadcrumbs: [],
    });

    render(<FileBrowser cwd="proj" embedded mode="page" fileType="notebook" />);

    expect(await screen.findByRole("button", { name: "folder" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "analysis.ipynb" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "notes.md" })).not.toBeInTheDocument();
  });

  it("compacts a chain of single-child folders in page mode", async () => {
    const entry = (path: string, isDir: boolean): FileListEntry => ({
      path, name: path.split("/").at(-1)!, isDir, size: 0, modified: 1,
    });
    files.directory.mockImplementation(async (_cwd: string, path: string) => ({
      entries: path === "" ? [entry("src", true)]
        : path === "src" ? [entry("src/features", true)]
          : path === "src/features" ? [entry("src/features/files", true)]
            : [entry("src/features/files/index.ts", false)],
      breadcrumbs: [],
    }));
    render(<FileBrowser cwd="proj" embedded mode="page" />);

    fireEvent.click(await screen.findByRole("button", { name: "src" }));
    expect(await screen.findByRole("button", { name: "src/features/files" })).toHaveAttribute("title", "src/features/files");
    expect(screen.getByRole("button", { name: "index.ts" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "src/features/files" }));
    expect(await screen.findByRole("button", { name: "src" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "index.ts" })).not.toBeInTheDocument();
  });

  it("shows root rows before work/ finishes and starts Git after the initial listings", async () => {
    let finishWork!: (value: { entries: FileListEntry[] }) => void;
    files.directory
      .mockResolvedValueOnce({ entries: sidebarEntries(["work", "reports"]) })
      .mockImplementationOnce(() => new Promise<{ entries: FileListEntry[] }>((resolve) => { finishWork = resolve; }));

    render(<FileBrowser cwd="proj" embedded mode="pane" />);

    expect(await screen.findByRole("button", { name: "reports" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "work" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Refresh files" }).querySelector("svg")).not.toHaveClass("animate-spin");
    expect(files.gitStatus).not.toHaveBeenCalled();

    await act(async () => { finishWork({ entries: sidebarEntries(["data.csv"]) }); });
    expect(screen.getByRole("button", { name: "data.csv" })).toBeInTheDocument();
    expect(files.gitStatus).toHaveBeenCalledTimes(1);
  });

  it("shows git status for files and aggregates it on parent folders", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [
        { name: "results", path: "results", isDir: true, size: 0, modified: 1 },
        { name: "draft.txt", path: "draft.txt", isDir: false, size: 1, modified: 1 },
      ],
      breadcrumbs: [],
    });
    files.gitStatus.mockResolvedValueOnce({
      repository: true,
      entries: { "results/report.csv": " M", "draft.txt": "??" },
      stats: { "results/report.csv": { additions: 12, deletions: 3 }, "draft.txt": { additions: 8, deletions: 0 } },
    });
    render(<FileBrowser cwd="proj" embedded mode="page" />);

    const folderStats = await screen.findByLabelText("Git changes: +12 / -3 lines");
    expect(folderStats).toHaveTextContent("+12-3");
    expect(folderStats.firstElementChild).toHaveClass("text-ok-text");
    expect(folderStats.lastElementChild).toHaveClass("text-error-text");
    const untracked = screen.getByLabelText("Git changes: +8 / -0 lines");
    expect(untracked).toHaveTextContent("+8");
  });

  it("filters the tree to changed files and their parent folders in git workspaces", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [
        { name: "results", path: "results", isDir: true, size: 0, modified: 1 },
        { name: "notes.md", path: "notes.md", isDir: false, size: 1, modified: 1 },
      ],
      breadcrumbs: [],
    });
    files.gitStatus.mockResolvedValueOnce({ repository: true, entries: { "results/report.csv": " M" }, stats: {} });
    render(<FileBrowser cwd="proj" embedded mode="page" />);

    expect(await screen.findByRole("button", { name: "notes.md" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Show changed files only" }));
    expect(screen.getByRole("button", { name: /^results/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "notes.md" })).not.toBeInTheDocument();
  });

  it("reveals and highlights a nested file requested by another workspace surface", async () => {
    const entry = (path: string, isDir: boolean): FileListEntry => ({ path, name: path.split("/").at(-1)!, isDir, size: 1, modified: 1 });
    files.directory.mockImplementation(async (_cwd: string, path: string) => ({
      entries: path === "" ? [entry("results", true)]
        : path === "results" ? [entry("results/final", true)]
          : [entry("results/final/report.csv", false)],
      breadcrumbs: [],
    }));
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "results" });

    act(() => useUiStore.getState().revealInFileTree("proj", "results/final/report.csv"));

    const target = await screen.findByRole("button", { name: "report.csv" });
    expect(target).toHaveClass("ring-accent/40");
    expect(files.directory).toHaveBeenCalledWith("proj", "results", expect.any(AbortSignal));
    expect(files.directory).toHaveBeenCalledWith("proj", "results/final", expect.any(AbortSignal));
  });

  it("scrolls to an offscreen reveal after async loading commits the target row", async () => {
    virtualTree.windowSize = 1;
    virtualTree.scroll.mockClear();
    try {
      const entry = (path: string, isDir = false): FileListEntry => ({ path, name: path.split("/").at(-1)!, isDir, size: 1, modified: 1 });
      const folder = entry("results", true);
      const target = entry("results/final/report.csv");
      let finishDirectory!: (result: { entries: FileListEntry[]; breadcrumbs: [] }) => void;
      const pendingDirectory = new Promise<{ entries: FileListEntry[]; breadcrumbs: [] }>((resolve) => { finishDirectory = resolve; });
      files.directory.mockImplementation(async (_cwd: string, path: string) => {
        if (path === "") return { entries: [folder], breadcrumbs: [] };
        if (path === "results") return { entries: [entry("results/final", true)], breadcrumbs: [] };
        return pendingDirectory;
      });
      render(<FileBrowser cwd="proj" embedded mode="page" />);
      await screen.findByRole("button", { name: "results" });

      act(() => useUiStore.getState().revealInFileTree("proj", target.path));
      expect(virtualTree.scroll).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "report.csv" })).not.toBeInTheDocument();
      await act(async () => finishDirectory({ entries: [target], breadcrumbs: [] }));

      const row = await screen.findByRole("button", { name: "report.csv" });
      expect(virtualTree.scroll).toHaveBeenCalledExactlyOnceWith({ index: expect.any(Number), align: "center" });
      expect(virtualTree.scroll.mock.calls[0]?.[0].index).toBe(1);
      expect(row).toHaveFocus();
    } finally {
      virtualTree.windowSize = 0;
    }
  });

  it.each(["pane", "sidebar"] as const)("ignores stale listings during concurrent folder toggles in %s mode", async (mode) => {
    const entry = (path: string, isDir = false): FileListEntry => ({
      path, name: path.split("/").at(-1)!, isDir, size: 1, modified: 1,
    });
    type Listing = { entries: FileListEntry[]; breadcrumbs: [] };
    let resolveOld!: (value: Listing) => void;
    let resolveNew!: (value: Listing) => void;
    let resolveOther!: (value: Listing) => void;
    const oldListing = new Promise<Listing>((resolve) => { resolveOld = resolve; });
    const newListing = new Promise<Listing>((resolve) => { resolveNew = resolve; });
    const otherListing = new Promise<Listing>((resolve) => { resolveOther = resolve; });
    const rootEntries = [entry("a", true), entry("b", true)];
    files.sidebar.mockResolvedValue(rootEntries);
    let visits = 0;
    files.directory.mockImplementation(async (_cwd: string, path: string) => {
      if (!path) return { entries: rootEntries, breadcrumbs: [] };
      if (path === "b") return otherListing;
      return visits++ ? newListing : oldListing;
    });
    render(<FileBrowser cwd="proj" embedded mode={mode} />);
    const a = await screen.findByRole("button", { name: "a" });
    const b = screen.getByRole("button", { name: "b" });
    fireEvent.click(a);
    fireEvent.click(b);
    fireEvent.click(a);
    fireEvent.click(a);
    await act(async () => resolveNew({ entries: [entry("a/fresh.txt")], breadcrumbs: [] }));
    await act(async () => resolveOther({ entries: [entry("b/other.txt")], breadcrumbs: [] }));
    await act(async () => resolveOld({ entries: [entry("a/stale.txt")], breadcrumbs: [] }));
    expect(screen.getByRole("button", { name: "fresh.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "other.txt" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "stale.txt" })).not.toBeInTheDocument();
  });

  it("keeps newer tree navigation focused when an earlier End target mounts", async () => {
    virtualTree.windowSize = 2;
    virtualTree.deferScroll = true;
    virtualTree.scroll.mockClear();
    try {
      files.directory.mockResolvedValueOnce({
        entries: ["a.txt", "b.txt", "c.txt"].map((name) => ({ name, path: name, isDir: false, size: 1, modified: 1 })),
        breadcrumbs: [],
      });
      render(<FileBrowser cwd="proj" embedded mode="page" />);
      const first = await screen.findByRole("button", { name: "a.txt" });
      act(() => first.focus());
      fireEvent.keyDown(first, { key: "End" });
      expect(virtualTree.scroll).toHaveBeenCalledExactlyOnceWith({ index: 2, align: "center" });
      expect(screen.queryByRole("button", { name: "c.txt" })).not.toBeInTheDocument();

      fireEvent.keyDown(first, { key: "ArrowDown" });
      const second = screen.getByRole("button", { name: "b.txt" });
      expect(second).toHaveFocus();

      // Mount the delayed target alongside the row the user just focused.
      virtualTree.windowSize = 3;
      act(() => {
        virtualTree.finishScroll?.();
      });
      expect(await screen.findByRole("button", { name: "c.txt" })).not.toHaveFocus();
      expect(second).toHaveFocus();
    } finally {
      virtualTree.windowSize = 0;
      virtualTree.deferScroll = false;
      virtualTree.finishScroll = undefined;
    }
  });

  it("loads a pending reveal without taking focus back from the search field", async () => {
    const folder = { name: "results", path: "results", isDir: true, size: 0, modified: 1 };
    const file = { name: "report.csv", path: "results/report.csv", isDir: false, size: 1, modified: 1 };
    let finishDirectory!: (result: { entries: FileListEntry[]; breadcrumbs: [] }) => void;
    const pendingDirectory = new Promise<{ entries: FileListEntry[]; breadcrumbs: [] }>((resolve) => { finishDirectory = resolve; });
    files.directory.mockImplementation(async (_cwd: string, path: string) =>
      path === "" ? { entries: [folder], breadcrumbs: [] } : pendingDirectory,
    );
    virtualTree.scroll.mockClear();
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "results" });
    act(() => useUiStore.getState().revealInFileTree("proj", file.path));
    expect(files.directory).toHaveBeenCalledWith("proj", "results", expect.any(AbortSignal));
    const search = screen.getByRole("searchbox", { name: "Search files by name or type" });
    act(() => search.focus());

    await act(async () => finishDirectory({ entries: [file], breadcrumbs: [] }));

    expect(await screen.findByRole("button", { name: "report.csv" })).toBeInTheDocument();
    expect(search).toHaveFocus();
    expect(virtualTree.scroll).not.toHaveBeenCalled();
  });

  it("supports arrow-key movement and serializes rows as composer references", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [
        { name: "a.txt", path: "a.txt", isDir: false, size: 1, modified: 1 },
        { name: "b.txt", path: "b.txt", isDir: false, size: 1, modified: 1 },
      ],
      breadcrumbs: [],
    });
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    const first = await screen.findByRole("button", { name: "a.txt" });
    const second = screen.getByRole("button", { name: "b.txt" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    await vi.waitFor(() => expect(second).toHaveFocus());

    const setData = vi.fn();
    fireEvent.dragStart(second, { dataTransfer: { setData, effectAllowed: "none" } });
    expect(setData).toHaveBeenCalledWith("application/x-pi-science-workspace-reference", JSON.stringify({ cwd: "proj", path: "b.txt", name: "b.txt", isDir: false }));
  });

  it("marks references for the target conversation and toggles them from the context menu", async () => {
    files.directory.mockResolvedValueOnce({
      entries: [{ name: "report.csv", path: "data/report.csv", isDir: false, size: 1, modified: 1 }],
      breadcrumbs: [],
    });
    render(<FileBrowser cwd="proj" embedded mode="page" conversationKey="session-a" />);
    const row = await screen.findByRole("button", { name: "report.csv" });

    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Reference file" }));
    expect(row).toHaveAttribute("data-referenced", "true");
    expect(useUiStore.getState().workspaceReferences).toEqual([{
      cwd: "proj", conversationKey: "session-a", path: "data/report.csv", name: "report.csv", isDir: false,
    }]);

    fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove file reference" }));
    expect(row).not.toHaveAttribute("data-referenced");
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
  });

  it("sorts siblings naturally at each depth without moving files out of their parent", async () => {
    const entry = (path: string, isDir: boolean): FileListEntry => ({
      path, name: path.split("/").at(-1)!, isDir, size: 0, modified: 1,
    });
    files.sidebar.mockResolvedValueOnce([
      entry("file10.csv", false), entry("dir10", true), entry("file2.csv", false), entry("dir2", true),
    ]);
    files.directory.mockResolvedValueOnce({
      entries: [
        entry("dir2/plot10.png", false), entry("dir2/sub10", true),
        entry("dir2/plot2.png", false), entry("dir2/sub2", true),
      ],
      breadcrumbs: [{ name: "dir2", path: "dir2" }],
    });
    render(<FileBrowser cwd="proj" embedded />);
    await screen.findByRole("button", { name: "dir2" });
    const names = () => screen.getAllByRole("button").map(button => button.textContent?.trim()).filter(Boolean);
    expect(names()).toEqual(["dir2", "dir10", "file2.csv", "file10.csv"]);
    fireEvent.click(screen.getByRole("button", { name: "dir2" }));
    await screen.findByRole("button", { name: "sub2" });
    expect(names()).toEqual([
      "dir2", "sub2", "sub10", "plot2.png", "plot10.png",
      "dir10", "file2.csv", "file10.csv",
    ]);
    expect(screen.getByRole("button", { name: "dir2" })).toHaveAttribute("aria-expanded", "true");
  });

  it("clears a failed root load when a later background refresh succeeds", async () => {
    vi.useFakeTimers();
    files.sidebar.mockRejectedValueOnce(new Error("offline"));
    render(<FileBrowser cwd="proj" embedded />);

    await act(async () => {});
    expect(screen.getByText("Unable to load files")).toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.queryByText("Unable to load files")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "work" })).toBeInTheDocument();
  });

  it("ignores a stale root failure after a newer listing succeeds", async () => {
    let rejectFirst!: (error: Error) => void;
    files.sidebar.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }));
    render(<FileBrowser cwd="proj" embedded />);
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "Refresh files" }));
    expect(await screen.findByRole("button", { name: "work" })).toBeInTheDocument();

    await act(async () => rejectFirst(new Error("offline")));
    expect(screen.queryByText("Unable to load files")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "work" })).toBeInTheDocument();
  });

  it("keeps the existing listing when a refresh fails", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    await screen.findByRole("button", { name: "work" });

    files.sidebar.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh files" }));
    await act(async () => {});

    expect(screen.getByRole("button", { name: "work" })).toBeInTheDocument();
    expect(screen.queryByText("Unable to load files")).not.toBeInTheDocument();
  });

  it("pauses embedded requests while inactive and refreshes immediately when shown again", async () => {
    const view = render(<FileBrowser cwd="proj" embedded active={false} />);
    await act(async () => {});
    expect(files.sidebar).not.toHaveBeenCalled();
    vi.useFakeTimers();
    view.rerender(<FileBrowser cwd="proj" embedded active />);
    await act(async () => {});
    expect(files.sidebar).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(files.sidebar).toHaveBeenCalledTimes(2);
    view.rerender(<FileBrowser cwd="proj" embedded active={false} />);
    act(() => useRuntimeStore.setState({ fileRevision: 1 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(files.sidebar).toHaveBeenCalledTimes(2);
    view.rerender(<FileBrowser cwd="proj" embedded active />);
    await act(async () => {});
    expect(files.sidebar).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(files.sidebar).toHaveBeenCalledTimes(4);
  });

  it("fills the embedded panel without resize or collapse controls and preserves refresh", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    await screen.findByText("data.csv");
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Files" })).not.toBeInTheDocument();
    const before = files.sidebar.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh files" }));
    await vi.waitFor(() => expect(files.sidebar.mock.calls.length).toBeGreaterThan(before));
    expect(files.invalidate).toHaveBeenCalledTimes(1);
  });

  it("places the root drop hint at the bottom and marks it for narrow-container hiding", () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    const hint = screen.getByText("Drop files here to upload to the workspace root");
    expect(hint).toHaveClass("mt-auto", "justify-center", "text-center", "file-browser-drop-hint");
  });

  it("loads the root and auto-opens work/ on first load", async () => {
    render(<FileBrowser cwd="proj" />);
    fireEvent.click(screen.getByText("Files"));
    await screen.findByText("data.csv");
    expect(files.sidebar.mock.calls.some((call) => call[0] === "proj")).toBe(true);
    expect(files.directory.mock.calls.some((call) => call[0] === "proj" && call[1] === "work")).toBe(true);
  });

  it("exposes the expand toggle and refresh as real buttons", async () => {
    render(<FileBrowser cwd="proj" />);
    const expand = screen.getByRole("button", { name: "Files" });
    fireEvent.click(expand);
    await screen.findByText("data.csv");

    const refresh = screen.getByRole("button", { name: "Refresh files" });
    const callsBefore = files.sidebar.mock.calls.length;
    fireEvent.click(refresh);
    expect(files.invalidate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(files.sidebar.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("lets keyboard users resize the expanded file browser", async () => {
    render(<FileBrowser cwd="proj" />);
    fireEvent.click(screen.getByRole("button", { name: "Files" }));

    const resize = screen.getByRole("separator", { name: "Resize file browser" });
    expect(resize).toHaveAttribute("aria-valuenow", "288");
    fireEvent.keyDown(resize, { key: "ArrowUp" });

    expect(resize).toHaveAttribute("aria-valuenow", "304");
    expect(useUiStore.getState().sidebarFileBrowserHeight).toBe(304);
  });

  it("resizes the expanded file browser by dragging its top edge", () => {
    render(<FileBrowser cwd="proj" />);
    fireEvent.click(screen.getByRole("button", { name: "Files" }));

    const resize = screen.getByRole("separator", { name: "Resize file browser" });
    fireEvent.pointerDown(resize, { button: 0, pointerId: 1, clientY: 300 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 200 });
    expect(resize).toHaveAttribute("aria-valuenow", "388");
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 200 });

    expect(useUiStore.getState().sidebarFileBrowserHeight).toBe(388);
  });

  it("re-reads every expanded folder when the file revision bumps", async () => {
    render(<FileBrowser cwd="proj" />);
    fireEvent.click(screen.getByText("Files"));
    await screen.findByText("data.csv");
    vi.mocked(files.directory).mockClear();
    act(() => { useRuntimeStore.setState({ fileRevision: 1 }); });
    await vi.waitFor(() => expect(files.directory).toHaveBeenCalledWith("proj", "work", expect.anything()));
  });

  it("refreshes an arbitrary expanded folder on revision bump (not just work/)", async () => {
    render(<FileBrowser cwd="proj" />);
    fireEvent.click(screen.getByText("Files"));
    await screen.findByText("data.csv");
    // Expand a second folder.
    fireEvent.click(screen.getByText("reports"));
    await screen.findByText("plot.png");
    vi.mocked(files.directory).mockClear();
    act(() => { useRuntimeStore.setState({ fileRevision: 2 }); });
    await vi.waitFor(() => expect(files.directory).toHaveBeenCalledWith("proj", "reports", expect.anything()));
  });

  it("shows files created while a folder was closed after reopening it", async () => {
    render(<FileBrowser cwd="proj" />);
    fireEvent.click(screen.getByText("Files"));
    await screen.findByText("data.csv");
    // Close work/, then a new file appears on the server.
    fireEvent.click(screen.getByText("work"));
    await vi.waitFor(() => expect(screen.queryByText("data.csv")).toBeNull());
    vi.mocked(files.directory).mockImplementation(async (_cwd: string, subdir: string) => ({
      entries: subdir === "work" ? sidebarEntries(["data.csv", "new.csv"]) : sidebarEntries(["plot.png"]),
      breadcrumbs: [{ name: subdir, path: subdir }],
    }));
    // Reopen: the listing must be re-read, not reused from a stale cache.
    fireEvent.click(screen.getByText("work"));
    await screen.findByText("new.csv");
  });

  it("does not poll when collapsed", async () => {
    render(<FileBrowser cwd="proj" />);
    await act(async () => {});
    const callsBefore = files.sidebar.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(files.sidebar.mock.calls.length).toBe(callsBefore);
  });

  it("stops the loading indicator when a quiet poll supersedes a visible load", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    const refresh = screen.getByRole("button", { name: "Refresh files" });
    await vi.waitFor(() => expect(refresh.querySelector("svg")).not.toHaveClass("animate-spin"));

    let resolveVisibleLoad!: (entries: FileListEntry[]) => void;
    files.sidebar
      .mockImplementationOnce(() => new Promise<FileListEntry[]>((resolve) => { resolveVisibleLoad = resolve; }))
      .mockResolvedValue(sidebarEntries(["work", "reports"]));

    fireEvent.click(refresh);
    expect(refresh.querySelector("svg")).toHaveClass("animate-spin");

    const callsBeforePoll = files.sidebar.mock.calls.length;
    await vi.waitFor(() => expect(files.sidebar.mock.calls.length).toBeGreaterThan(callsBeforePoll), { timeout: 3_000 });
    await act(async () => { resolveVisibleLoad(sidebarEntries(["work", "reports"])); });

    await vi.waitFor(() => expect(refresh.querySelector("svg")).not.toHaveClass("animate-spin"));
  });

  it("copies the workspace-relative and absolute path from the row menu", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<FileBrowser cwd="/workspaces/proj" />);
    fireEvent.click(screen.getByText("Files"));
    const row = (await screen.findByText("data.csv")).closest("button")!;

    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));
    // The mock lists the entry with its bare name; the real API returns the
    // workspace-relative path.
    expect(writeText).toHaveBeenLastCalledWith("data.csv");

    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy absolute path" }));
    expect(writeText).toHaveBeenLastCalledWith("/workspaces/proj/data.csv");
  });

  it("reports a refused clipboard instead of failing silently", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
    render(<FileBrowser cwd="/workspaces/proj" />);
    fireEvent.click(screen.getByText("Files"));
    const row = (await screen.findByText("data.csv")).closest("button")!;

    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));

    const { useFeedback } = await import("../../components/feedback/feedback-context");
    await vi.waitFor(() => expect(vi.mocked(useFeedback().toast)).toHaveBeenCalledWith("Copy failed", "error"));
  });
});

describe("FileBrowser inline create and rename", () => {
  const entry = (path: string, isDir = false): FileListEntry => ({ path, name: path.split("/").at(-1)!, isDir, size: 0, modified: 1 });
  const useTree = (root: FileListEntry[], children: Record<string, FileListEntry[]> = {}) => {
    files.sidebar.mockReset().mockResolvedValue(root);
    files.directory.mockReset().mockImplementation(async (_cwd: string, subdir: string) => ({ entries: children[subdir] ?? [], breadcrumbs: [] }));
  };
  const openMenu = (row: HTMLElement) => fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
  const menuLabels = () => screen.getAllByRole("menuitem").map((item) => item.textContent);

  it("lists New file and New folder first in the row menu for file and folder rows", async () => {
    useTree([entry("work", true), entry("notes.md")], { work: [] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    for (const name of ["work", "notes.md"]) {
      const row = await screen.findByRole("button", { name });
      openMenu(row);
      await screen.findByRole("menu");
      expect(menuLabels().slice(0, 2)).toEqual(["New file", "New folder"]);
      fireEvent.keyDown(document, { key: "Escape" });
      await vi.waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    }
  });

  it("creates a folder inside the folder row the menu was opened on", async () => {
    useTree([entry("work", true)], { work: [] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    openMenu(await screen.findByRole("button", { name: "work" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New folder" }));
    const input = await screen.findByRole("textbox", { name: "Folder name" });
    fireEvent.change(input, { target: { value: "sub" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() => expect(files.mkdir).toHaveBeenCalledWith("/workspaces/proj", "work/sub", { exclusive: true }));
  });

  it("creates a file beside the file row the menu was opened on", async () => {
    useTree([entry("work", true)], { work: [entry("work/data.csv")] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    openMenu(await screen.findByRole("button", { name: "data.csv" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New file" }));
    const input = await screen.findByRole("textbox", { name: "File name" });
    fireEvent.change(input, { target: { value: "x.csv" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() => expect(files.createFile).toHaveBeenCalledWith("/workspaces/proj", "work/x.csv"));
  });

  it("renames the row in place with the current name prefilled", async () => {
    useTree([entry("data.csv")]);
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    openMenu(await screen.findByRole("button", { name: "data.csv" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByRole("textbox", { name: "Rename" });
    expect(input).toHaveValue("data.csv");
    fireEvent.change(input, { target: { value: "renamed.csv" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() => expect(files.rename).toHaveBeenCalledWith("/workspaces/proj", "data.csv", "renamed.csv"));
  });

  it("keeps a single name input when a nested create replaces an open one", async () => {
    useTree([entry("work", true)], { work: [] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    expect(await screen.findAllByRole("textbox")).toHaveLength(1);
    openMenu(await screen.findByRole("button", { name: "work" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New folder" }));
    await vi.waitFor(() => expect(screen.getAllByRole("textbox")).toHaveLength(1));
  });

  it("keeps the typed name and shows the inline conflict on a duplicate", async () => {
    useTree([entry("work", true)], { work: [] });
    files.createFile.mockRejectedValueOnce(new ApiError("File already exists", 409));
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    await screen.findByRole("button", { name: "work" });
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    const input = await screen.findByRole("textbox", { name: "File name" });
    fireEvent.change(input, { target: { value: "dup.csv" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("A file or folder with that name already exists"));
    expect(screen.getByRole("textbox", { name: "File name" })).toHaveValue("dup.csv");
    expect(useFeedback().toast).not.toHaveBeenCalled();
  });

  it("submits exactly once when Enter is followed by blur", async () => {
    useTree([entry("work", true)], { work: [] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);
    await screen.findByRole("button", { name: "work" });
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    const input = await screen.findByRole("textbox", { name: "File name" });
    fireEvent.change(input, { target: { value: "one.csv" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    await vi.waitFor(() => expect(useFeedback().toast).toHaveBeenCalledWith("File \"one.csv\" created", "success"));
    expect(files.createFile).toHaveBeenCalledTimes(1);
  });
});


describe("FileBrowser external file uploads", () => {
  const entry = (path: string, isDir = false): FileListEntry => ({
    path, name: path.split("/").at(-1)!, isDir, size: 0, modified: 1,
  });
  const transfer = (names = ["experiment.csv"]) => ({
    types: ["Files"],
    files: names.map((name) => new File(["data"], name)),
    dropEffect: "none",
  });
  const leaveAt = (target: Element, dataTransfer: ReturnType<typeof transfer>, clientX: number, clientY: number) => {
    const event = createEvent.dragLeave(target, { dataTransfer });
    // jsdom has no DragEvent constructor, so set coordinates on the native event.
    Object.defineProperties(event, { clientX: { value: clientX }, clientY: { value: clientY }, relatedTarget: { value: null } });
    fireEvent(target, event);
  };
  const rootZone = () => screen.getByLabelText("Drop files here to upload to the workspace root");
  const request = vi.mocked(apiRequest);

  beforeEach(() => {
    request.mockReset().mockResolvedValue({ ok: true });
    files.sidebar.mockReset().mockResolvedValue([entry("work", true), entry("reports", true), entry("readme.md")]);
    files.directory.mockReset().mockImplementation(async (_cwd: string, subdir: string) => ({
      entries: subdir === "work" ? [entry("work/data", true)] : [entry(`${subdir}/experiment.csv`)],
      breadcrumbs: [],
    }));
  });

  it("uploads to a collapsed nested directory, opens it, and preserves other expanded folders", async () => {
    const bubble = vi.fn();
    render(<div onDrop={bubble}><FileBrowser cwd="proj" embedded /></div>);
    const folder = await screen.findByRole("button", { name: "data" });
    const reports = screen.getByRole("button", { name: "reports" });
    fireEvent.click(reports);
    await screen.findByRole("button", { name: "experiment.csv" });
    const dataTransfer = transfer();
    fireEvent.dragEnter(folder.querySelector("span")!, { dataTransfer });
    expect(folder).toHaveAttribute("data-drop-state", "valid");
    const leaveChild = createEvent.dragLeave(folder, { dataTransfer });
    Object.defineProperty(leaveChild, "relatedTarget", { value: folder.querySelector("span") });
    fireEvent(folder, leaveChild);
    expect(folder).toHaveAttribute("data-drop-state", "valid");
    // Browsers may omit relatedTarget while moving between children.
    vi.spyOn(rootZone(), "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 200, bottom: 400 } as DOMRect);
    fireEvent.dragEnter(folder, { dataTransfer });
    fireEvent.dragEnter(folder.querySelector("span")!, { dataTransfer });
    leaveAt(folder, dataTransfer, 50, 80);
    expect(folder).toHaveAttribute("data-drop-state", "valid");
    fireEvent.dragOver(folder, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe("copy");
    fireEvent.drop(folder, { dataTransfer });
    await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Uploaded: 1; failed/skipped: 0."));
    const [url, options] = request.mock.calls[0];
    const params = new URL(String(url), "http://localhost").searchParams;
    expect(params.get("cwd")).toBe("proj");
    expect(params.get("path")).toBe("work/data/experiment.csv");
    expect(options?.method).toBe("POST");
    expect((options!.body as FormData).get("file")).toBe(dataTransfer.files[0]);
    expect(files.invalidate).toHaveBeenCalled();
    expect(folder).toHaveAttribute("aria-expanded", "true");
    expect(reports).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "work" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("button", { name: "experiment.csv" })).toHaveLength(2);
    expect(folder).not.toHaveAttribute("data-drop-state");
    expect(bubble).not.toHaveBeenCalled();
    expect(useUiStore.getState().inspectorOpen).toBe(false);
    expect(useUiStore.getState().workspaceReferences).toHaveLength(0);
  });

  it("reveals root uploads without exceeding 30 entries, including on subsequent polls", async () => {
    const { workspaceFiles: realFiles } = await import("../../lib/workspace/workspace-files");
    let uploaded = false;
    const rootEntries = [...Array.from({ length: 2000 }, (_, i) => entry(`file${i}.csv`)), entry("z-upload.csv")];
    files.directory.mockImplementation(async () => ({ entries: uploaded ? rootEntries : [], breadcrumbs: [] }));
    files.sidebar.mockImplementation(realFiles.sidebar.bind({ ...realFiles, directory: files.directory }));
    request.mockImplementation(async () => { uploaded = true; return { ok: true }; });
    const view = render(<FileBrowser cwd="proj" embedded />);
    await screen.findByText("No files to show");
    const zone = rootZone();
    fireEvent.dragOver(zone, { dataTransfer: transfer(["z-upload.csv"]) });
    expect(zone).toHaveClass("ring-accent/60");
    fireEvent.drop(zone, { dataTransfer: transfer(["z-upload.csv"]) });
    await screen.findByRole("button", { name: "z-upload.csv" });
    expect(new URL(String(request.mock.calls[0][0]), "http://localhost").searchParams.get("path")).toBe("z-upload.csv");
    expect(screen.getAllByRole("button")).toHaveLength(33); // 30 entries, new-file, new-folder, refresh
    expect(zone).not.toHaveClass("ring-accent/60");
    vi.useFakeTimers();
    view.rerender(<FileBrowser cwd="proj" embedded active={false} />);
    view.rerender(<FileBrowser cwd="proj" embedded />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(files.sidebar).toHaveBeenLastCalledWith("proj", undefined, ["z-upload.csv"]);
    expect(screen.getAllByRole("button")).toHaveLength(33); //
    expect(screen.getByRole("button", { name: "z-upload.csv" })).toBeInTheDocument();
    view.rerender(<FileBrowser cwd="other" embedded />);
    await act(async () => {});
    expect(files.sidebar).toHaveBeenLastCalledWith("other", expect.anything(), []);
  });

  it.each([30, 50])("keeps root folders visible and usable after a batch of %i uploads and polling", async (count) => {
    const { workspaceFiles: realFiles } = await import("../../lib/workspace/workspace-files");
    const rootEntries = [entry("work", true), entry("data", true), entry("reports", true)];
    files.directory.mockImplementation(async (_cwd: string, subdir: string) => ({
      entries: subdir ? [] : [...rootEntries], breadcrumbs: [],
    }));
    files.sidebar.mockImplementation(realFiles.sidebar.bind({ ...realFiles, directory: files.directory }));
    request.mockImplementation(async (_url, options) => {
      const file = (options!.body as FormData).get("file") as File;
      rootEntries.push(entry(file.name));
      return { ok: true };
    });
    render(<FileBrowser cwd="proj" embedded />);
    const work = await screen.findByRole("button", { name: "work" });
    await vi.waitFor(() => expect(work).toHaveAttribute("aria-expanded", "true"));
    const names = Array.from({ length: count }, (_, i) => `upload${i}.csv`);
    fireEvent.drop(rootZone(), { dataTransfer: transfer(names) });
    await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(`Uploaded: ${count}; failed/skipped: 0.`));
    const assertRoot = () => {
      expect(screen.getAllByRole("button")).toHaveLength(33); // 3 folders, 27 uploads, new-file, new-folder, refresh
      for (const name of ["work", "data", "reports"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
      expect(work).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("button", { name: names.at(-1)! })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: names[0] })).not.toBeInTheDocument();
    };
    assertRoot();
    expect(files.sidebar).toHaveBeenCalledWith("proj", expect.any(AbortSignal), names.slice(-30));
    expect(files.invalidate).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    assertRoot();
    files.directory.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "reports" }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "reports" })).toHaveAttribute("aria-expanded", "true");
    expect(files.directory).toHaveBeenCalledWith("proj", "reports");
  });

  it.each([false, true])("prevents file navigation on the header when embedded=%s", async (embedded) => {
    const bubble = vi.fn();
    render(<div onDrop={bubble}><FileBrowser cwd="proj" embedded={embedded} /></div>);
    if (embedded) await screen.findByRole("button", { name: "reports" });
    const header = embedded ? screen.getByText("Files") : screen.getByRole("button", { name: "Files" });
    for (const target of [header, screen.getByRole("button", { name: "Refresh files" })]) {
      const dataTransfer = transfer();
      const over = createEvent.dragOver(target, { dataTransfer });
      fireEvent(target, over);
      expect(over.defaultPrevented).toBe(true);
      expect(dataTransfer.dropEffect).toBe("none");
      const drop = createEvent.drop(target, { dataTransfer });
      fireEvent(target, drop);
      expect(drop.defaultPrevented).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();
    expect(bubble).not.toHaveBeenCalled();
    const textDrop = createEvent.drop(header, { dataTransfer: { types: ["text/plain"], files: [] } });
    fireEvent(header, textDrop);
    expect(textDrop.defaultPrevented).toBe(false);
    expect(bubble).toHaveBeenCalledTimes(1);
  });

  it("prevents file navigation on the upload status without starting another upload", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    fireEvent.drop(folder, { dataTransfer: transfer() });
    await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Uploaded: 1"));
    const drop = createEvent.drop(screen.getByRole("status"), { dataTransfer: transfer() });
    fireEvent(screen.getByRole("status"), drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("uploads the entire batch before refreshing expanded directories once", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    await screen.findByRole("button", { name: "data" });
    fireEvent.click(screen.getByRole("button", { name: "reports" }));
    await screen.findByRole("button", { name: "experiment.csv" });
    let finishRefresh!: (entries: FileListEntry[]) => void;
    files.sidebar.mockClear().mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
    files.directory.mockClear();
    fireEvent.drop(screen.getByRole("button", { name: "reports" }), { dataTransfer: transfer(["one.csv", "two.csv", "three.csv"]) });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(files.invalidate).toHaveBeenCalledTimes(1);
    expect(files.sidebar).toHaveBeenCalledTimes(1);
    expect(files.directory).not.toHaveBeenCalled();
    await act(async () => finishRefresh([entry("work", true), entry("reports", true)]));
    expect(files.directory).toHaveBeenCalledTimes(2);
    expect(files.directory).toHaveBeenCalledWith("proj", "work", expect.anything());
    expect(files.directory).toHaveBeenCalledWith("proj", "reports", expect.anything());
    expect(screen.getByRole("status")).toHaveTextContent("Uploaded: 3; failed/skipped: 0.");
  });

  it("clears a nested drag leaving the tree with no relatedTarget or window drop", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    const zone = rootZone();
    vi.spyOn(zone, "getBoundingClientRect").mockReturnValue({ left: 10, top: 10, right: 210, bottom: 410 } as DOMRect);
    for (const target of [zone, folder, folder.querySelector("span")!, folder.querySelector("svg")!]) {
      fireEvent.dragEnter(target, { dataTransfer: transfer(), clientX: 50, clientY: 80 });
    }
    expect(folder).toHaveAttribute("data-drop-state", "valid");
    leaveAt(folder.querySelector("span")!, transfer(), 50, 80);
    expect(folder).toHaveAttribute("data-drop-state", "valid");
    leaveAt(zone, transfer(), -5, 80);
    expect(folder).not.toHaveAttribute("data-drop-state");
    fireEvent.dragEnter(zone, { dataTransfer: transfer(), clientX: 50, clientY: 80 });
    expect(zone).toHaveClass("ring-accent/60");
    leaveAt(zone, transfer(), 0, 0);
    expect(zone).not.toHaveClass("ring-accent/60");
  });

  it("rejects ordinary file targets without bubbling or uploading to root", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    const file = await screen.findByRole("button", { name: "readme.md" });
    const dataTransfer = transfer();
    fireEvent.dragOver(file, { dataTransfer });
    expect(file).toHaveAttribute("data-drop-state", "invalid");
    expect(dataTransfer.dropEffect).toBe("none");
    fireEvent.drop(file, { dataTransfer });
    expect(request).not.toHaveBeenCalled();
    expect(file).not.toHaveAttribute("data-drop-state");
  });

  it("continues a batch after conflicts, size errors, network and path failures, and reports filenames", async () => {
    request.mockRejectedValueOnce(new ApiError("exists", 409))
      .mockRejectedValueOnce(new ApiError("large", 413))
      .mockRejectedValueOnce(new Error("Network unavailable"))
      .mockRejectedValueOnce(new ApiError("Path outside workspace", 403))
      .mockResolvedValueOnce({ ok: true });
    render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    fireEvent.drop(folder, { dataTransfer: transfer(["exists.csv", "large.pdf", "network.csv", "bad.csv", "experiment.csv"]) });
    await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Uploaded: 1; failed/skipped: 4."));
    expect(screen.getByRole("status")).toHaveTextContent("exists.csv: Skipped: a file with this name already exists");
    expect(screen.getByRole("status")).toHaveTextContent("large.pdf: Request exceeds the upload limit (default 10 MiB including form data)");
    expect(screen.getByRole("status")).toHaveTextContent("network.csv: Network unavailable");
    expect(screen.getByRole("status")).toHaveTextContent("bad.csv: Path outside workspace");
    expect(request).toHaveBeenCalledTimes(5);
    expect(useFeedback().toast).toHaveBeenCalledWith(expect.stringContaining("Uploaded: 1; failed/skipped: 4."), "error");
    expect(folder).not.toHaveAttribute("data-drop-state");
    await screen.findByRole("button", { name: "experiment.csv" });
  });

  it("shows progress, disallows overlapping uploads, and clears state after all uploads fail", async () => {
    let reject!: (error: Error) => void;
    request.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    fireEvent.drop(folder, { dataTransfer: transfer() });
    expect(screen.getByRole("status")).toHaveTextContent("Uploading 1/1: experiment.csv");
    expect(rootZone()).toHaveAttribute("aria-busy", "true");
    fireEvent.drop(folder, { dataTransfer: transfer() });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("offline")));
    expect(screen.getByRole("status")).toHaveTextContent("Uploaded: 0; failed/skipped: 1.");
    expect(rootZone()).toHaveAttribute("aria-busy", "false");
    expect(files.invalidate).not.toHaveBeenCalled();
  });

  it("clears highlights on leave, Escape, drag cancellation and workspace changes", async () => {
    const view = render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    for (const clear of [
      () => fireEvent.dragLeave(rootZone(), { dataTransfer: transfer(), relatedTarget: document.body }),
      () => fireEvent.keyDown(window, { key: "Escape" }),
      () => fireEvent.dragEnd(window),
      () => fireEvent.drop(window),
    ]) {
      fireEvent.dragOver(folder, { dataTransfer: transfer() });
      expect(folder).toHaveAttribute("data-drop-state", "valid");
      clear();
      expect(folder).not.toHaveAttribute("data-drop-state");
    }
    fireEvent.dragOver(folder, { dataTransfer: transfer() });
    view.rerender(<FileBrowser cwd="other" embedded />);
    expect(folder).not.toHaveAttribute("data-drop-state");
  });

  it("does not intercept text or internal link drags", async () => {
    const bubble = vi.fn();
    render(<div onDrop={bubble}><FileBrowser cwd="proj" embedded /></div>);
    const folder = await screen.findByRole("button", { name: "reports" });
    const dataTransfer = { types: ["text/uri-list"], files: [] };
    fireEvent.dragOver(folder, { dataTransfer });
    expect(folder).not.toHaveAttribute("data-drop-state");
    fireEvent.drop(folder, { dataTransfer });
    expect(bubble).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("aborts an old workspace batch without applying its results to the new workspace", async () => {
    let finish!: (value: unknown) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    fireEvent.drop(folder, { dataTransfer: transfer(["one.csv", "two.csv"]) });
    const signal = request.mock.calls[0][1]?.signal;
    view.rerender(<FileBrowser cwd="other" embedded />);
    expect(signal?.aborted).toBe(true);
    await act(async () => finish({ ok: true }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(useFeedback().toast).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "reports" })).toHaveAttribute("aria-expanded", "false");
  });

  it("rejects directory drops and synthetic path names while continuing with real files", async () => {
    render(<FileBrowser cwd="proj" embedded />);
    const folder = await screen.findByRole("button", { name: "reports" });
    const dataTransfer = {
      types: ["Files"], files: [],
      items: [
        { kind: "file", webkitGetAsEntry: () => ({ name: "data", isDirectory: true }) },
        ...["../escape.csv", "experiment.csv"].map((name) => ({ kind: "file", getAsFile: () => new File(["x"], name) })),
      ],
    };
    fireEvent.drop(folder, { dataTransfer });
    await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Uploaded: 1; failed/skipped: 2."));
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("data: Folder uploads are not supported");
    expect(screen.getByRole("status")).toHaveTextContent("../escape.csv: Invalid file name");
  });
});

describe("FileBrowser download menu", () => {
  const fileRow: FileListEntry = { path: "notes.md", name: "notes.md", isDir: false, size: 3, modified: 1 };

  it("downloads a file row under its own name and closes the menu", async () => {
    files.sidebar.mockReset().mockResolvedValue([fileRow]);
    files.directory.mockReset().mockResolvedValue({ entries: [], breadcrumbs: [] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);

    const row = (await screen.findByText("notes.md")).closest("button")!;
    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download" }));

    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledWith("/workspaces/proj", "notes.md", "notes.md"));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("reports a failed download instead of failing silently", async () => {
    files.sidebar.mockReset().mockResolvedValue([fileRow]);
    files.directory.mockReset().mockResolvedValue({ entries: [], breadcrumbs: [] });
    downloadFile.mockRejectedValueOnce(new Error("Unable to read file: notes.md"));
    render(<FileBrowser cwd="/workspaces/proj" embedded />);

    const row = (await screen.findByText("notes.md")).closest("button")!;
    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Download" }));

    await vi.waitFor(() => expect(useFeedback().toast).toHaveBeenCalledWith("Unable to read file: notes.md", "error"));
  });

  it("does not offer Download on a folder row", async () => {
    files.sidebar.mockReset().mockResolvedValue([{ path: "reports", name: "reports", isDir: true, size: 0, modified: 1 }]);
    files.directory.mockReset().mockResolvedValue({ entries: [], breadcrumbs: [] });
    render(<FileBrowser cwd="/workspaces/proj" embedded />);

    const row = (await screen.findByText("reports")).closest("button")!;
    fireEvent.contextMenu(row, { clientX: 20, clientY: 30 });
    expect(await screen.findByRole("menuitem", { name: "Open a conversation to reference files" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("menuitem", { name: "Download" })).toBeNull();
  });
});

describe("FileBrowser tree keyboard navigation", () => {
  it("supports ArrowRight/ArrowLeft expand/collapse/parent, Home/End, typeahead, and inline input isolation", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    files.directory.mockReset().mockImplementation(async (_cwd: string, subdir: string) => {
      if (!subdir) {
        return {
          entries: [
            { name: "alpha", path: "alpha", isDir: true, size: 0, modified: 1 },
            { name: "mid.txt", path: "mid.txt", isDir: false, size: 1, modified: 1 },
            { name: "zebra.csv", path: "zebra.csv", isDir: false, size: 1, modified: 1 },
          ],
          breadcrumbs: [],
        };
      }
      if (subdir === "alpha") {
        return {
          entries: [{ name: "nested.py", path: "alpha/nested.py", isDir: false, size: 1, modified: 1 }],
          breadcrumbs: [{ name: "alpha", path: "alpha" }],
        };
      }
      return { entries: [], breadcrumbs: [] };
    });

    render(<FileBrowser cwd="proj" embedded mode="page" />);
    const alpha = await screen.findByRole("button", { name: "alpha" });
    const zebra = screen.getByRole("button", { name: "zebra.csv" });

    alpha.focus();
    fireEvent.keyDown(alpha, { key: "End" });
    expect(zebra).toHaveFocus();

    fireEvent.keyDown(zebra, { key: "Home" });
    expect(alpha).toHaveFocus();

    fireEvent.keyDown(alpha, { key: "z" });
    expect(zebra).toHaveFocus();

    fireEvent.keyDown(zebra, { key: "Home" });
    expect(alpha).toHaveFocus();
    fireEvent.keyDown(alpha, { key: "ArrowRight" });
    const nested = await screen.findByRole("button", { name: "nested.py" }, { timeout: 500 });
    expect(alpha).toHaveAttribute("aria-expanded", "true");
    await act(async () => vi.advanceTimersByTimeAsync(256));

    fireEvent.keyDown(alpha, { key: "ArrowRight" });
    expect(nested).toHaveFocus();

    fireEvent.keyDown(nested, { key: "ArrowLeft" });
    expect(alpha).toHaveFocus();

    fireEvent.keyDown(alpha, { key: "ArrowLeft" });
    await vi.waitFor(() => expect(alpha).toHaveAttribute("aria-expanded", "false"), { timeout: 500 });

    fireEvent.contextMenu(screen.getByRole("button", { name: "zebra.csv" }), { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }, { timeout: 500 }));
    const renameInput = await screen.findByRole("textbox", { name: "Rename" }, { timeout: 500 });
    expect(screen.getByRole("tree").querySelector("[inert]")).toBeInTheDocument();
    fireEvent.change(renameInput, { target: { value: "zebra-edited.csv" } });
    fireEvent.keyDown(renameInput, { key: "Home" });
    fireEvent.keyDown(renameInput, { key: "a" });
    expect(renameInput).toHaveFocus();

    await act(async () => vi.advanceTimersByTimeAsync(256));
    expect(screen.getByRole("tree").querySelector("[inert]")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Rename" })).toBe(renameInput);
    expect(renameInput).toHaveFocus();
    expect(renameInput).toHaveValue("zebra-edited.csv");
  });
});
