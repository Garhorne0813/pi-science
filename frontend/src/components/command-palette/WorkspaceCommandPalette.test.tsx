import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import i18n from "../../i18n";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { queryClient } from "../../lib/client/query-client";
import { workspaceFiles, workspaceFilesKey } from "../../lib/workspace";
import { pinnedFileInspector } from "../../lib/artifacts";
import { WorkspaceCommandPalette } from "./WorkspaceCommandPalette";
import { useCommandPaletteShortcut } from "./useCommandPaletteShortcut";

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
    <AstryxTestWrapper>
      <MemoryRouter initialEntries={[cwd ? `/workspace/${encodeURIComponent(cwd)}` : "/"]}>
        <Harness cwd={cwd} />
      </MemoryRouter>
    </AstryxTestWrapper>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  queryClient.clear();
  useUiStore.setState({
    theme: "light",
    locale: "en",
    settingsOpen: false,
    inspectorOpen: false,
    inspectorTabs: [],
    activeInspectorTabId: null,
    fileTreeOpen: false,
  });
  useRuntimeStore.setState({
    cwd: "/proj",
    sessions: [
      { id: "s1", name: "RNA-seq pipeline", updatedAt: "2026-01-01T00:00:00Z" } as never,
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
      expect(within(dialog).getAllByText("Sessions").length).toBeGreaterThan(0);
      expect(within(dialog).getAllByText("Files").length).toBeGreaterThan(0);
      expect(within(dialog).getAllByText("Settings").length).toBeGreaterThan(0);
      expect(within(dialog).getAllByText("Navigation").length).toBeGreaterThan(0);
      expect(within(dialog).getByRole("option", { name: /RNA-seq pipeline/ })).toBeInTheDocument();
      expect(within(dialog).getByRole("option", { name: /notes\.md/ })).toBeInTheDocument();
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
    const input = within(dialog).getByRole("combobox", { name: "Search commands, sessions, files, and settings" });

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
    fireEvent.change(secondInput, { target: { value: "Run history" } });
    fireEvent.click(await within(secondDialog).findByRole("option", { name: "Run history" }));
    expect(screen.getByTestId("palette-location")).toHaveTextContent("/workspace/%2Fproj/runs");
  });
});
