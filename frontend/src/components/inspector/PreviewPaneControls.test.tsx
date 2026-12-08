import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PreviewLayoutMenu } from "./PreviewLayoutMenu";
import { PreviewPaneControls } from "./PreviewPaneControls";
import { useUiStore } from "@/lib/ui";
import i18n from "@/i18n";

const file = {
  variant: "file" as const,
  path: "report.md",
  filename: "report.md",
  cwd: "project",
};

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  cleanup();
  useUiStore.getState().closeInspector();
  useUiStore.setState({ previewPaneSide: "right", fileTreeOpen: false });
});

describe("PreviewPaneControls", () => {
  it("keeps the visibility toggle last and preserves tabs while hidden", () => {
    useUiStore.getState().openInspector(file);
    render(<PreviewPaneControls />);

    const hide = screen.getByRole("button", { name: "Hide preview panel" });
    const controls = hide.parentElement!;
    expect(controls).toHaveClass("fixed", "right-2", "preview-pane-controls");
    expect(hide.querySelector("svg")).toHaveAttribute("width", "14");
    expect(controls.lastElementChild).toBe(hide);

    fireEvent.click(hide);
    expect(useUiStore.getState().inspectorOpen).toBe(false);
    expect(useUiStore.getState().inspectorTabs).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Preview layout" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show preview panel" }));
    expect(useUiStore.getState().inspectorOpen).toBe(true);
  });

  it("expands and restores the preview while keeping the visibility toggle fixed", () => {
    useUiStore.getState().openInspector(file);
    render(<PreviewPaneControls embedded layoutControl={<PreviewLayoutMenu />} />);

    const layout = screen.getByRole("button", { name: "Preview layout" });
    fireEvent.click(layout);
    expect(screen.getByRole("menuitem", { name: "Split preview" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Expand preview panel" }));
    expect(useUiStore.getState().inspectorMaximized).toBe(true);

    fireEvent.click(layout);
    expect(screen.getByRole("menuitem", { name: "Expand preview panel" })).toHaveAttribute("aria-current", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Split preview" }));
    expect(useUiStore.getState().inspectorMaximized).toBe(false);
  });

  it("can anchor the controls inside a left-side preview pane", () => {
    useUiStore.setState({ previewPaneSide: "left" });
    useUiStore.getState().openInspector(file);
    render(<PreviewPaneControls embedded />);

    const hide = screen.getByRole("button", { name: "Hide preview panel" });
    expect(hide.parentElement).toHaveClass("flex", "shrink-0");
    expect(hide.parentElement).not.toHaveClass("fixed");
  });

  it("opens and closes the file tree without requiring a preview tab", () => {
    render(<PreviewPaneControls showFileTreeToggle />);

    fireEvent.click(screen.getByRole("button", { name: "Show file tree" }));
    expect(useUiStore.getState()).toMatchObject({ fileTreeOpen: true, inspectorOpen: true });

    fireEvent.click(screen.getByRole("button", { name: "Hide file tree" }));
    expect(useUiStore.getState()).toMatchObject({ fileTreeOpen: false, inspectorOpen: false });
  });
});
