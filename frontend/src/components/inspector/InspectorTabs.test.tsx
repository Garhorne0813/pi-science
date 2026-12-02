import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { InspectorTabs } from "./InspectorTabs";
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
  return <InspectorTabs tabs={tabs} activeTabId={activeTabId} cwd="project" />;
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

  it("reserves fixed control space and keeps tab content at a stable height", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);
    const tabs = useUiStore.getState().inspectorTabs;
    render(<InspectorTabs tabs={tabs} activeTabId={inspectorTabId(second)} cwd="project" reserveControls />);

    const tablist = screen.getByRole("tablist", { name: "Open file previews" });
    const reservedStrip = tablist.closest("div.flex.h-11.min-w-0") as HTMLElement | null;
    expect(reservedStrip).not.toBeNull();
    expect(reservedStrip).toHaveClass("h-11", "border-b", "border-border", "mr-20");
    expect(reservedStrip?.parentElement).toHaveClass("h-11", "border-b", "border-border", "bg-surface");
    const controls = screen.getByRole("button", { name: "Expand workspace" }).parentElement!;
    expect(controls).toHaveClass("absolute", "right-card");
    expect(controls.parentElement).toBe(reservedStrip?.parentElement);
    const activeTab = screen.getByRole("tab", { name: "two.txt" });
    expect(activeTab).toHaveAttribute("aria-selected", "true");
    expect(activeTab).toHaveClass("text-ui-label");
    expect(activeTab.querySelector("button")).toBeNull();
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

    fireEvent.click(screen.getByRole("button", { name: "Focus file" }));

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
    const maximize = screen.getByRole("button", { name: "Focus file" });
    // jsdom does not move focus during fireEvent.click; a real click focuses
    // the trigger, which is exactly what the restore path relies on.
    maximize.focus();
    fireEvent.click(maximize);

    const dialog = screen.getByRole("dialog", { name: "two.txt" });
    expect(dialog).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "two.txt" })).toBeNull();
    expect(document.activeElement).toBe(maximize);
  });

  it("traps Tab inside the expanded dialog", () => {
    useUiStore.getState().openInspector(file("two.txt"));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Focus file" }));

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
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    act(() => useUiStore.setState({ inspectorMaximized: true }));
    fireEvent.click(screen.getByRole("button", { name: "Focus file" }));
    expect(screen.getByRole("button", { name: "Reset zoom to 100%" })).toHaveTextContent("110%");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(useUiStore.getState().inspectorMaximized).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => useUiStore.getState().openInspector(second));
    fireEvent.click(screen.getByRole("tab", { name: "one.txt" }));
    expect(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Reset zoom to 100%" })).toHaveTextContent("110%");
    expect(screen.getByText("one.txt content").closest("[tabindex]")).toHaveStyle({ fontSize: "13.75px" });
  });

  it("does not offer or apply generic zoom to a scientific view", async () => {
    useUiStore.getState().openInspector({ ...file("features.bed"), content: "chr1\t0\t100\tgene" });
    render(<Harness />);
    await screen.findByText(/1 feature$/);
    expect(screen.queryByRole("button", { name: "Reset zoom to 100%" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Focus file" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('[style*="zoom"]')).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Reset zoom to 100%" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Zoom in" })).toBeInTheDocument();
  });

  it("includes the iframe after toolbar controls and contains focus returning from it", async () => {
    useUiStore.getState().openInspector(file("interactive.html"));
    render(<><button>Background action</button><Harness /></>);
    fireEvent.click(screen.getByRole("button", { name: "Focus file" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Focus file" }));

    const header = within(screen.getByRole("dialog", { name: "two.txt" })).getByRole("banner");
    const zoomGroup = screen.getByRole("button", { name: "Reset zoom to 100%" }).parentElement;
    const editButton = within(header).getByRole("button", { name: "Edit file" });
    const historyButton = within(header).getByRole("button", { name: "Version history" });
    const maximizeButton = within(header).getByRole("button", { name: "Exit focus" });
    for (const button of [editButton, historyButton, maximizeButton]) {
      expect(button).toHaveClass("h-icon", "w-icon", "rounded-input", "text-text");
    }
    expect(Array.from(header.children).indexOf(zoomGroup as Element)).toBeLessThan(
      Array.from(header.children).indexOf(editButton),
    );

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByRole("button", { name: "Reset zoom to 100%" })).toHaveTextContent("110%");

    fireEvent.click(screen.getByRole("button", { name: "Reset zoom to 100%" }));
    expect(screen.getByRole("button", { name: "Reset zoom to 100%" })).toHaveTextContent("100%");

    fireEvent.wheel(screen.getByRole("dialog", { name: "two.txt" }).querySelector("[data-preview-viewport]")!, { ctrlKey: true, deltaY: -100 });
    expect(screen.getByRole("button", { name: "Reset zoom to 100%" })).toHaveTextContent("122%");
  });
});
