import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import i18n from "@/i18n";
import type { FileListEntry } from "./FileContextMenu";
import { FileBrowser } from "./FileBrowser";

// A windowing Virtuoso: only a couple of rows exist in the DOM at a time and
// scrollToIndex moves the window, so Home/End must wait for the row to mount.
vi.mock("react-virtuoso", async () => {
  const React = await import("react");
  const Virtuoso = React.forwardRef(function Virtuoso(
    { data, itemContent }: { data: unknown[]; itemContent: (index: number, item: unknown) => React.ReactNode },
    ref: React.Ref<unknown>,
  ) {
    const [window, setWindow] = React.useState({ start: 0, size: 2 });
    React.useImperativeHandle(ref, () => ({
      scrollToIndex: ({ index }: { index: number }) => {
        setWindow({ start: Math.max(0, index - 1), size: 3 });
      },
    }), []);
    return (
      <>
        {data.slice(window.start, window.start + window.size).map((item, offset) => {
          const index = window.start + offset;
          return <div key={index}>{itemContent(index, item)}</div>;
        })}
      </>
    );
  });
  return { Virtuoso };
});

vi.mock("../../lib/client/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/client/api")>(),
  apiRequest: vi.fn(),
}));

const rootEntries: FileListEntry[] = Array.from({ length: 6 }, (_, index) => ({
  name: `file-${index + 1}.txt`,
  path: `file-${index + 1}.txt`,
  isDir: false,
  size: index + 1,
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
      sidebar: vi.fn(async () => rootEntries),
      search: vi.fn(async () => []),
      gitStatus: vi.fn(async () => ({ repository: false, entries: {}, stats: {} })),
      directory: vi.fn(async () => ({ entries: rootEntries, breadcrumbs: [] })),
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
  const toast = vi.fn();
  const confirm = vi.fn(async () => true);
  return { useFeedback: () => ({ toast, confirm }) };
});

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  useRuntimeStore.setState({ fileRevision: 0, cwd: "proj", activeSessionId: "s1" });
  useUiStore.setState({ inspectorOpen: false, inspectorData: null, sidebarFileBrowserHeight: 288, fileTreeReveal: null, workspaceReferences: [] });
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

describe("FileBrowser virtualized keyboard focus", () => {
  it("focuses the last row after End when it was never mounted", async () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "file-1.txt" });

    act(() => screen.getByRole("button", { name: "file-1.txt" }).focus());
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });

    await vi.waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "file-6.txt" }));
    });
  });

  it("returns focus to the first row after Home from the bottom window", async () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "file-1.txt" });

    act(() => screen.getByRole("button", { name: "file-1.txt" }).focus());
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "file-6.txt" }));
    });

    fireEvent.keyDown(screen.getByRole("tree"), { key: "Home" });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "file-1.txt" }));
    });
  });
});
