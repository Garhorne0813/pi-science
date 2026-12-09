import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotebookEditor } from "./NotebookEditor";
import { InspectorShell } from "../inspector/InspectorShell";
import { LIGHTWEIGHT_PREVIEW_QUERY } from "../inspector/use-lightweight-preview";
import { InspectorCloseDialog } from "../inspector/InspectorCloseDialog";
import { useUiStore, inspectorTabId } from "@/lib/ui";
import { readArtifact, writeArtifact } from "../../lib/files";
import { notebookRuntime, type CellResult } from "../../lib/notebook";
import i18n from "../../i18n";

vi.mock("../../lib/files", () => ({
  readArtifact: vi.fn(),
  writeArtifact: vi.fn(),
  revealWorkspaceFile: vi.fn(),
}));

vi.mock("../../lib/notebook", () => ({
  notebookRuntime: { executeStreaming: vi.fn(), interrupt: vi.fn(), release: vi.fn() },
}));

const data = { variant: "notebook-file" as const, path: "notes.ipynb", cwd: "project", root: "workspace" as const };
const id = inspectorTabId(data);

function Harness({ responsive = false }: { responsive?: boolean }) {
  const isOpen = useUiStore((state) => state.inspectorTabs.some((tab) => tab.id === id));
  return (
    <>
      {isOpen && responsive && <InspectorShell inspector={data} tabId={id} compactHeader
        onClose={() => useUiStore.getState().closeInspectorTab(id)} />}
      {isOpen && !responsive && <NotebookEditor path={data.path} root={data.root} cwd={data.cwd} tabId={id} compactHeader
        onClose={() => useUiStore.getState().closeInspectorTab(id)} />}
      <InspectorCloseDialog />
    </>
  );
}

beforeEach(async () => {
  vi.resetAllMocks();
  await i18n.changeLanguage("en");
  useUiStore.getState().closeInspector();
  vi.mocked(readArtifact).mockResolvedValue({
    path: data.path, mime: "application/json", size: 102, encoding: "utf8",
    data: JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [
      { id: "cell-1", cell_type: "code", source: "print(1)", metadata: {}, execution_count: null, outputs: [] },
    ] }),
  });
  useUiStore.getState().openInspector(data);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useUiStore.getState().closeInspector();
});

describe("NotebookEditor tab closing", () => {
  async function editCell() {
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "print(2)" } });
  }

  it("keeps notebook drafts registered while the lightweight fallback is displayed", async () => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", (query: string) => query === LIGHTWEIGHT_PREVIEW_QUERY ? media : { matches: false });
    vi.mocked(writeArtifact).mockResolvedValue({ ok: true, path: data.path, size: 128 });
    render(<Harness responsive />);
    await editCell();

    const setLightweight = (matches: boolean) => act(() => {
      media.matches = matches;
      media.dispatchEvent(new Event("change"));
    });
    setLightweight(true);
    expect(await screen.findByText(/Preview is available on desktop/)).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(useUiStore.getState().inspectorEdits[id]?.dirty).toBe(true);
    setLightweight(false);
    expect(await screen.findByText("2", { selector: ".hljs-number" })).toBeInTheDocument();
    expect(readArtifact).toHaveBeenCalledTimes(1);

    setLightweight(true);
    act(() => useUiStore.getState().closeInspectorTab(id));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and close" }));
    await vi.waitFor(() => expect(useUiStore.getState().inspectorTabs).toHaveLength(0));
    expect(writeArtifact).toHaveBeenCalledExactlyOnceWith(data.path, data.root, data.cwd, expect.stringContaining("print(2)"));
  });

  it("keeps the draft after a failed batch save and retries without duplicating a write", async () => {
    vi.mocked(writeArtifact).mockRejectedValueOnce(new Error("Write failed"))
      .mockResolvedValueOnce({ ok: true, path: data.path, size: 128 });
    render(<Harness />);
    await editCell();
    act(() => useUiStore.getState().closeAllInspectorTabs());

    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and close" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Some changes could not be saved");
    expect(useUiStore.getState().inspectorTabs).toHaveLength(1);
    expect(screen.getByText("2", { selector: ".hljs-number" })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Save and close" }));
    await vi.waitFor(() => expect(useUiStore.getState().inspectorTabs).toHaveLength(0));
    expect(writeArtifact).toHaveBeenCalledTimes(2);
    expect(writeArtifact).toHaveBeenLastCalledWith(data.path, data.root, data.cwd, expect.stringContaining("print(2)"));
  });

  it("does not allow discard or a second write while a Notebook save is running", async () => {
    let finish!: (result: Awaited<ReturnType<typeof writeArtifact>>) => void;
    vi.mocked(writeArtifact).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<Harness />);
    await editCell();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    act(() => useUiStore.getState().closeInspectorTab(id));

    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(within(dialog).getByRole("button", { name: "Discard changes" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Save and close" })).toBeDisabled();
    expect(writeArtifact).toHaveBeenCalledTimes(1);

    await act(async () => finish({ ok: true, path: data.path, size: 128 }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save and close" }));
    expect(useUiStore.getState().inspectorTabs).toHaveLength(0);
    expect(writeArtifact).toHaveBeenCalledTimes(1);
  });
  it("keeps a running cell alive when the user discards its unsaved output and closes the tab", async () => {
    let finish!: (result: CellResult) => void;
    vi.mocked(notebookRuntime.executeStreaming).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<Harness />);
    fireEvent.click(await screen.findByRole("button", { name: "Run code cell 1" }));
    expect(notebookRuntime.executeStreaming).toHaveBeenCalledWith(expect.any(String), data.cwd, "python", "print(1)", undefined,
      expect.objectContaining({ notebookPath: data.path }), expect.any(Function));

    act(() => useUiStore.getState().closeInspectorTab(id));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(within(dialog).getByRole("button", { name: "Save and close" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));

    expect(useUiStore.getState().inspectorTabs).toHaveLength(0);
    expect(notebookRuntime.interrupt).not.toHaveBeenCalled();
    expect(notebookRuntime.release).not.toHaveBeenCalled();
    await act(async () => finish({ ok: true, stdout: "", result: "1", error: null }));
  });

});
