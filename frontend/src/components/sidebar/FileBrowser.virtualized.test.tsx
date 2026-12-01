import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import i18n from "@/i18n";
import type { FileListEntry } from "./FileContextMenu";
import { FileBrowser } from "./FileBrowser";

// A windowing Virtuoso: only a couple of rows exist in the DOM at a time and
// scrollToIndex moves the window, so Home/End must wait for the row to mount.
// `scrollGate.defer` lets a test hold the window move and prove what happens to
// a focus request when the user takes over first.
const scrollGate = vi.hoisted(() => ({
  defer: false,
  pending: null as (() => void) | null,
  calls: [] as number[],
}));

vi.mock("react-virtuoso", async () => {
  const React = await import("react");
  const Virtuoso = React.forwardRef(function Virtuoso(
    { data, itemContent }: { data: unknown[]; itemContent: (index: number, item: unknown) => React.ReactNode },
    ref: React.Ref<unknown>,
  ) {
    const [window, setWindow] = React.useState({ start: 0, size: 2 });
    React.useImperativeHandle(ref, () => ({
      scrollToIndex: ({ index }: { index: number }) => {
        scrollGate.calls.push(index);
        const apply = () => setWindow({ start: Math.max(0, index - 1), size: 3 });
        if (scrollGate.defer) scrollGate.pending = apply;
        else apply();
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
      directory: vi.fn(async (cwd: string) => cwd === "other"
        ? { entries: rootEntries.slice().reverse(), breadcrumbs: [] }
        : { entries: rootEntries, breadcrumbs: [] }),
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
  scrollGate.defer = false;
  scrollGate.pending = null;
  scrollGate.calls = [];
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

describe("FileBrowser focus ownership", () => {
  it("keeps focus in an input the user clicked while a row focus was pending", async () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "file-1.txt" });

    scrollGate.defer = true;
    act(() => screen.getByRole("button", { name: "file-1.txt" }).focus());
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });

    // The user takes over before the requested row mounts: click into the
    // search field.
    const search = screen.getByRole("searchbox");
    fireEvent.pointerDown(search);
    search.focus();
    expect(search).toHaveFocus();

    // Let the pending row mount; it must not take focus back.
    act(() => {
      scrollGate.pending?.();
      scrollGate.pending = null;
    });
    await screen.findByRole("button", { name: "file-6.txt" });
    expect(search).toHaveFocus();
  });

  it("keeps focus in a field reached by keyboard while a row focus was pending", async () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "file-1.txt" });

    scrollGate.defer = true;
    act(() => screen.getByRole("button", { name: "file-1.txt" }).focus());
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });

    // Keyboard navigation only: no pointerdown cancels the pending request.
    const search = screen.getByRole("searchbox");
    act(() => search.focus());
    expect(search).toHaveFocus();

    act(() => {
      scrollGate.pending?.();
      scrollGate.pending = null;
    });
    await screen.findByRole("button", { name: "file-6.txt" });
    expect(search).toHaveFocus();
  });

  it("keeps a pending reveal alive when virtualization parks focus on body", async () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "file-1.txt" });

    scrollGate.defer = true;
    act(() => screen.getByRole("button", { name: "file-1.txt" }).focus());
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });

    act(() => {
      document.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });

    act(() => {
      scrollGate.pending?.();
      scrollGate.pending = null;
    });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "file-6.txt" }));
    });
  });

  it("scrolls by the rendered row index while an inline editor is projected", async () => {
    render(<FileBrowser cwd="proj" embedded mode="page" />);
    await screen.findByRole("button", { name: "file-1.txt" });
    fireEvent.click(screen.getByRole("button", { name: "New file" }));
    await screen.findByRole("textbox", { name: "File name" });

    // End is pressed while the inline editor still has focus, so the editor row
    // stays projected. It occupies row 0, which makes file-6 rendered row 6.
    fireEvent.keyDown(screen.getByRole("tree"), { key: "End" });

    expect(scrollGate.calls.at(-1)).toBe(6);
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "file-6.txt" }));
    });
  });
});
