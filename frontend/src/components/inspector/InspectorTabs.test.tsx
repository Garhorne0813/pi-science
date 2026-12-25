import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { FeedbackContext } from "../feedback/feedback-context";
import { InspectorCloseDialog } from "./InspectorCloseDialog";
import { InspectorTabs } from "./InspectorTabs";
import { LIGHTWEIGHT_PREVIEW_QUERY } from "./use-lightweight-preview";
import { inspectorTabId, useUiStore } from "@/lib/ui";
import type { FilePreviewInspector } from "../../types/thread";
import i18n from "../../i18n";

function file(path: string): FilePreviewInspector {
  return {
    variant: "file",
    path,
    filename: path,
    cwd: "project",
    root: "workspace",
    content: `${path} content`,
    language: "plaintext",
  };
}

function Harness() {
  const tabs = useUiStore((state) => state.inspectorTabs);
  const activeTabId = useUiStore((state) => state.activeInspectorTabId);
  if (!activeTabId) return null;
  return (
    <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
      <InspectorTabs tabs={tabs} activeTabId={activeTabId} cwd="project" />
      <InspectorCloseDialog />
    </FeedbackContext.Provider>
  );
}

function openFocus() {
  fireEvent.click(screen.getByRole("button", { name: "Preview layout" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Focus file" }));
}

function zoomIn() {
  fireEvent.click(screen.getByRole("button", { name: /^Zoom \d+%$/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Zoom in" }));
}

beforeEach(async () => {
  useUiStore.getState().closeInspector();
  useUiStore.setState({ fileTreeOpen: false });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("InspectorTabs", () => {
  it("shows the mobile fallback for notebook files without opening the notebook editor", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === LIGHTWEIGHT_PREVIEW_QUERY, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    useUiStore.getState().openInspector({ variant: "notebook-file", path: "analysis.ipynb", root: "workspace", cwd: "project" });
    render(<Harness />);
    expect(await screen.findByText(/Preview is available on desktop/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /run cell/i })).not.toBeInTheDocument();
  });

  it("switches and closes file tabs", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);
    render(<Harness />);

    expect(screen.getByRole("tab", { name: "two.txt" })).toHaveAttribute("aria-selected", "true");
    const activePanel = screen.getByRole("tabpanel");
    expect(within(activePanel).getByRole("banner")).toHaveClass("min-h-9");
    expect(within(activePanel).queryByRole("button", { name: "Close" })).toBeNull();
    expect(within(activePanel).queryByRole("button", { name: "Open" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "one.txt" }));
    expect(screen.getByRole("tab", { name: "one.txt" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("button", { name: "Close one.txt" }));
    expect(screen.queryByRole("tab", { name: "one.txt" })).toBeNull();
    expect(useUiStore.getState().activeInspectorTabId).toBe(inspectorTabId(second));
  });

  it("renders a dedicated close button per tab and truncates long filenames without overlapping", () => {
    const first = file("differential_expression_deseq2_results_cohort_a_normalized_counts.csv");
    const second = file("single_cell_trajectory_analysis_umap_clusters_annotated_v2.tsv");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);
    render(<Harness />);

    const firstTab = screen.getByRole("tab", { name: first.filename });
    const secondTab = screen.getByRole("tab", { name: second.filename });
    expect(firstTab).toHaveClass("min-w-0", "flex-1", "truncate");
    expect(secondTab).toHaveClass("min-w-0", "flex-1", "truncate");
    expect(firstTab.querySelector("button")).toBeNull();
    expect(secondTab.querySelector("button")).toBeNull();

    // Closing an inactive tab via its own close button keeps the active tab active.
    const closeFirst = screen.getByRole("button", { name: `Close ${first.filename}` });
    const closeSecond = screen.getByRole("button", { name: `Close ${second.filename}` });
    expect(closeFirst).toBeInTheDocument();
    expect(closeSecond).toBeInTheDocument();

    fireEvent.click(closeFirst);
    expect(screen.queryByRole("tab", { name: first.filename })).toBeNull();
    expect(screen.getByRole("tab", { name: second.filename })).toHaveAttribute("aria-selected", "true");
    expect(useUiStore.getState().activeInspectorTabId).toBe(inspectorTabId(second));
  });

  it("does not mount an inactive preview until its tab is selected", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);
    render(<Harness />);

    expect(screen.queryByText("one.txt content")).toBeNull();
    expect(screen.getByText("two.txt content")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "one.txt" }));
    expect(screen.getByText("one.txt content")).toBeInTheDocument();
  });

  it("keeps the preview pane open on the file tree after closing the last tab", () => {
    const only = file("one.txt");
    useUiStore.getState().setFileTreeOpen(true);
    useUiStore.getState().openInspector(only);

    useUiStore.getState().closeInspectorTab(inspectorTabId(only));

    expect(useUiStore.getState()).toMatchObject({
      inspectorOpen: true,
      fileTreeOpen: true,
      inspectorTabs: [],
      activeInspectorTabId: null,
    });
  });

  it("places layout and file-list controls outside the scrolling tab strip", () => {
    useUiStore.getState().openInspector(file("one.txt"));
    useUiStore.getState().openInspector(file("two.txt"));
    const { inspectorTabs, activeInspectorTabId } = useUiStore.getState();
    render(<InspectorTabs tabs={inspectorTabs} activeTabId={activeInspectorTabId!} cwd="project" showFileTreeToggle />);

    const tablist = screen.getByRole("tablist", { name: "Open file previews" });
    expect(tablist).toHaveClass("min-w-0", "flex-1", "overflow-x-auto");
    const bar = tablist.parentElement!;
    expect(bar.firstElementChild).toBe(screen.getByRole("button", { name: "Show file tree" }));
    expect(bar).toContainElement(screen.getByRole("button", { name: "Files 2" }));
    expect(tablist).not.toContainElement(screen.getByRole("button", { name: "Preview layout" }));
    expect(bar.lastElementChild).toContainElement(screen.getByRole("button", { name: "Hide preview panel" }));
  });

  it("uses a regular vertical mouse wheel to scroll overflowing tabs horizontally", () => {
    const tabs = [file("one.txt"), file("two.txt")].map((data) => ({ id: inspectorTabId(data), data }));
    render(<InspectorTabs tabs={tabs} activeTabId={tabs[0].id} cwd="project" />);

    const tablist = screen.getByRole("tablist", { name: "Open file previews" });
    Object.defineProperties(tablist, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 400 },
    });
    fireEvent.wheel(tablist, { deltaY: 60 });

    expect(tablist.scrollLeft).toBe(60);
  });

  it("keeps an unsaved draft while switching between tabs", async () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);
    useUiStore.getState().activateInspectorTab(inspectorTabId(first));
    render(<Harness />);

    const firstPanel = screen.getByRole("tabpanel");
    fireEvent.click(await within(firstPanel).findByLabelText("Edit file"));
    fireEvent.change(within(firstPanel).getByLabelText("Edit one.txt"), { target: { value: "unsaved draft" } });
    fireEvent.click(screen.getByRole("tab", { name: "two.txt" }));
    fireEvent.click(screen.getByRole("tab", { name: "one.txt" }));

    expect(within(screen.getByRole("tabpanel")).getByLabelText("Edit one.txt")).toHaveValue("unsaved draft");
  });

  it("opens the active preview in a 92% viewport dialog and restores it", () => {
    useUiStore.getState().openInspector(file("two.txt"));
    render(<Harness />);

    openFocus();

    const dialog = screen.getByRole("dialog", { name: "two.txt" });
    expect(dialog).toHaveStyle({ width: "92vw", height: "92vh", left: "4vw", top: "4vh" });
    expect(dialog.previousElementSibling).toHaveClass("bg-black/50");
    expect(dialog.previousElementSibling).not.toHaveClass("backdrop-blur-sm");
    expect(screen.getByRole("button", { name: "Exit focus" })).toHaveAttribute("aria-pressed", "true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "two.txt" })).toBeNull();
    expect(screen.getByRole("tabpanel")).toBeInTheDocument();
  });

  it("moves focus into the expanded dialog and restores it on close", () => {
    useUiStore.getState().openInspector(file("two.txt"));
    render(<Harness />);
    const maximize = screen.getByRole("button", { name: "Preview layout" });
    // jsdom does not move focus during fireEvent.click; a real click focuses
    // the trigger, which is exactly what the restore path relies on.
    maximize.focus();
    openFocus();

    const dialog = screen.getByRole("dialog", { name: "two.txt" });
    expect(dialog).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "two.txt" })).toBeNull();
    expect(document.activeElement).toBe(maximize);
  });

  it("leaves Escape inside a nested native dialog without an explicit role to that dialog", () => {
    useUiStore.getState().openInspector(file("two.txt"));
    render(<Harness />);
    openFocus();
    const panel = screen.getByRole("dialog", { name: "two.txt" });
    const nested = document.createElement("dialog");
    nested.open = true;
    const input = document.createElement("input");
    nested.appendChild(input);
    panel.appendChild(nested);
    input.focus();

    expect(fireEvent.keyDown(input, { key: "Escape", cancelable: true })).toBe(true);
    expect(screen.getByRole("dialog", { name: "two.txt" })).toBe(panel);
    nested.remove();
  });

  it("traps Tab inside the expanded dialog", () => {
    useUiStore.getState().openInspector(file("two.txt"));
    render(<Harness />);
    openFocus();

    const dialog = screen.getByRole("dialog", { name: "two.txt" });
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ));
    expect(focusables.length).toBeGreaterThan(0);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    last.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("preserves text size across focus, workspace expansion, and tab switches", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    render(<Harness />);
    zoomIn();
    act(() => useUiStore.setState({ inspectorMaximized: true }));
    openFocus();
    expect(screen.getByRole("button", { name: "Zoom 110%" })).toHaveTextContent("110%");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(useUiStore.getState().inspectorMaximized).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => useUiStore.getState().openInspector(second));
    fireEvent.click(screen.getByRole("tab", { name: "one.txt" }));
    expect(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Zoom 110%" })).toHaveTextContent("110%");
    expect(screen.getByText("one.txt content").closest("[tabindex]")).toHaveStyle({ fontSize: "13.75px" });
  });

  it("does not offer or apply generic zoom to a scientific view", async () => {
    useUiStore.getState().openInspector({ ...file("features.bed"), content: "chr1\t0\t100\tgene" });
    render(<Harness />);
    await screen.findByText(/1 feature$/);
    expect(screen.queryByRole("button", { name: "Reset zoom to 100%" })).toBeNull();
    openFocus();
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('[style*="zoom"]')).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Reset zoom to 100%" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Zoom in" })).toBeInTheDocument();
  });

  it("includes the iframe after toolbar controls and contains focus returning from it", async () => {
    useUiStore.getState().openInspector(file("interactive.html"));
    render(<><button>Background action</button><Harness /></>);
    openFocus();
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(dialog.querySelector("iframe")).not.toBeNull());
    expect(screen.getByRole("button", { name: "Background action" }).closest("[inert]")).not.toBeNull();
    const frame = dialog.querySelector("iframe")!;
    const toolbarButtons = within(dialog).getAllByRole("button");
    const lastToolbarButton = toolbarButtons.at(-1)!;
    lastToolbarButton.focus();
    expect(fireEvent.keyDown(lastToolbarButton, { key: "Tab" })).toBe(false);
    expect(frame).toHaveFocus();
    frame.focus();
    fireEvent.keyDown(frame, { key: "Tab" });
    expect(toolbarButtons[0]).toHaveFocus();
    screen.getByRole("button", { name: "Background action" }).focus();
    expect(toolbarButtons[0]).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Background action" }).closest("[inert]")).toBeNull();
    screen.getByRole("button", { name: "Background action" }).focus();
    expect(screen.getByRole("button", { name: "Background action" })).toHaveFocus();
  });

  it("zooms expanded preview content with controls and Ctrl+wheel", () => {
    useUiStore.getState().openInspector(file("two.txt"));
    render(<Harness />);
    openFocus();

    const header = within(screen.getByRole("dialog", { name: "two.txt" })).getByRole("banner");
    expect(within(header).getByRole("button", { name: "More file actions" })).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: "Edit file" })).toBeInTheDocument();
    zoomIn();
    expect(within(header).getByRole("button", { name: "Zoom 110%" })).toBeInTheDocument();

    fireEvent.click(within(header).getByRole("button", { name: "Zoom 110%" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reset zoom to 100%" }));
    expect(within(header).getByRole("button", { name: "Zoom 100%" })).toBeInTheDocument();

    fireEvent.wheel(screen.getByRole("dialog", { name: "two.txt" }).querySelector("[data-preview-viewport]")!, { ctrlKey: true, deltaY: -100 });
    expect(within(header).getByRole("button", { name: "Zoom 122%" })).toBeInTheDocument();
  });

  it("filters a long file list by path and offers bulk actions without a context click", async () => {
    for (let i = 0; i < 21; i++) {
      useUiStore.getState().openInspector({ ...file(`run-${i}/result.txt`), filename: "result.txt" });
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Files 21" }));
    fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "run-8/" } });
    fireEvent.click(screen.getByRole("button", { name: "result.txt (run-8/result.txt)" }));
    expect(useUiStore.getState().inspectorData).toMatchObject({ path: "run-8/result.txt" });

    fireEvent.click(screen.getByRole("button", { name: "Files 21" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close other tabs" }));
    expect(useUiStore.getState().inspectorTabs).toHaveLength(1);
    expect(useUiStore.getState().inspectorData).toMatchObject({ path: "run-8/result.txt" });
  });

  it("confirms a dirty tab close and leaves its draft intact on cancel", async () => {
    useUiStore.getState().openInspector(file("one.txt"));
    render(<Harness />);
    fireEvent.click(await screen.findByLabelText("Edit file"));
    fireEvent.change(screen.getByLabelText("Edit one.txt"), { target: { value: "keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Close one.txt" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Edit one.txt")).toHaveValue("keep this draft");

    fireEvent.click(screen.getByRole("button", { name: "Close one.txt" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Unsaved changes" })).getByRole("button", { name: "Discard changes" }));
    expect(screen.queryByRole("tab", { name: "one.txt" })).not.toBeInTheDocument();
  });
});
