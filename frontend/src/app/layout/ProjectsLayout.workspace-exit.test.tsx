import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackContext } from "../../components/feedback/feedback-context";
import i18n from "../../i18n";
import { readArtifact, writeArtifact } from "../../lib/files";
import { notebookRuntime } from "../../lib/notebook";
import { inspectorTabId, useUiStore } from "../../lib/ui";
import { clearNavigationGuards, registerNavigationGuard } from "../../lib/navigation-guard";
import { WorkspaceProvider } from "../../lib/workspace";
import { ProjectsLayout } from "./ProjectsLayout";

vi.mock("../../components/sidebar/WorkspaceProjectSwitcher", () => ({ WorkspaceProjectSwitcher: () => null }));
vi.mock("../../components/sidebar/SidebarMainArea", () => ({ SidebarMainArea: () => null }));
vi.mock("../../lib/files", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/files")>(),
  readArtifact: vi.fn(),
  writeArtifact: vi.fn(),
}));
vi.mock("../../lib/notebook", () => ({ notebookRuntime: { executeStreaming: vi.fn() } }));

const source = { cwd: "/work/a", sessionId: "session-a" };
const destination = { cwd: "/work/b", sessionId: "session-b" };
const route = ({ cwd, sessionId }: typeof source) => `/workspace/${encodeURIComponent(cwd)}/session/${sessionId}`;
const text = { variant: "file", filename: "report.txt", path: "report.txt", root: "workspace", cwd: source.cwd, content: "Original text" } as const;
const notebook = { variant: "notebook-file", path: "analysis.ipynb", root: "workspace", cwd: source.cwd } as const;
const notebookSource = JSON.stringify({
  nbformat: 4, nbformat_minor: 5, metadata: {},
  cells: [{ id: "cell-1", cell_type: "code", source: "print(1)", metadata: {}, execution_count: null, outputs: [] }],
});
const textDraft = "Text draft in A";
const notebookDraft = "print(2)";

beforeAll(async () => {
  await i18n.changeLanguage("en");
  await import("../../components/inspector/InspectorTabs");
}, 15_000);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readArtifact).mockResolvedValue({
    path: notebook.path, mime: "application/json", size: notebookSource.length, encoding: "utf8", data: notebookSource,
  });
  vi.mocked(writeArtifact).mockImplementation(async (path) => ({ ok: true, path, size: 12 }));
  vi.mocked(notebookRuntime.executeStreaming).mockResolvedValue({ ok: true, stdout: "", result: "2", error: null });
});

afterEach(() => {
  cleanup();
  clearNavigationGuards();
  useUiStore.setState({ inspectorCloseRequest: null, inspectorEdits: {}, fileTreeOpen: false });
  useUiStore.getState().closeInspector();
});

let pageGuardAllows = false;
const pageGuardResolve = vi.fn(async () => pageGuardAllows);
function PageGuardProbe() {
  useEffect(() => registerNavigationGuard({
    id: "test-page-guard",
    order: 0,
    shouldBlock: ({ current, next }) => current.pathname !== next.pathname,
    resolve: pageGuardResolve,
  }), []);
  return <span>Workspace session</span>;
}

async function mountWithDrafts() {
  const router = createMemoryRouter([{
    element: <WorkspaceProvider><ProjectsLayout /></WorkspaceProvider>,
    children: [{ path: "workspace/:cwd/session/:sessionId", element: <span>Workspace session</span> }],
  }], { initialEntries: [route(destination), route(source)], initialIndex: 1 });
  render(<FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
    <RouterProvider router={router} />
  </FeedbackContext.Provider>);

  act(() => useUiStore.getState().openInspector(text));
  fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit report.txt" }), { target: { value: textDraft } });

  act(() => useUiStore.getState().openInspector(notebook));
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Code cell 1" }), { target: { value: notebookDraft } });
  return router;
}

async function expectDrafts() {
  fireEvent.click(screen.getByRole("tab", { name: text.filename }));
  expect(screen.getByRole("textbox", { name: "Edit report.txt" })).toHaveValue(textDraft);
  fireEvent.click(screen.getByRole("tab", { name: notebook.path }));
  const run = screen.getByRole("button", { name: "Run code cell 1" });
  await act(async () => fireEvent.click(run));
  expect(notebookRuntime.executeStreaming).toHaveBeenCalledWith(
    expect.any(String), source.cwd, "python", notebookDraft, source.sessionId,
    expect.objectContaining({ notebookPath: notebook.path }), expect.any(Function),
  );
}

describe("workspace navigation with open inspector drafts", () => {
  it("resolves a page guard before the inspector save guard", async () => {
    pageGuardAllows = false;
    pageGuardResolve.mockClear();
    const router = createMemoryRouter([{
      element: <WorkspaceProvider><ProjectsLayout /></WorkspaceProvider>,
      children: [{ path: "workspace/:cwd/session/:sessionId", element: <PageGuardProbe /> }],
    }], { initialEntries: [route(destination), route(source)], initialIndex: 1 });
    render(<FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
      <RouterProvider router={router} />
    </FeedbackContext.Provider>);

    act(() => useUiStore.getState().openInspector(text));
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit report.txt" }), { target: { value: textDraft } });

    await act(async () => router.navigate(route(destination)));
    await waitFor(() => expect(pageGuardResolve).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe(route(source));
    expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument();
    expect(useUiStore.getState().inspectorEdits[inspectorTabId(text)]?.dirty).toBe(true);

    pageGuardAllows = true;
    await act(async () => router.navigate(route(destination)));
    const confirm = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(route(destination)));
  });

  it("keeps the original route, drafts, and Notebook session when Back is cancelled", async () => {
    const router = await mountWithDrafts();
    await act(async () => router.navigate(-1));
    const confirm = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(router.state.location.pathname).toBe(route(source));
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    expect(router.state.location.pathname).toBe(route(source));
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(confirm).not.toBeInTheDocument();
    await expectDrafts();
  }, 15_000);

  it("allows session navigation within the same workspace with drafts open", async () => {
    const router = await mountWithDrafts();
    const nextSession = route({ cwd: source.cwd, sessionId: "another-session-in-a" });
    await act(async () => router.navigate(nextSession));

    expect(router.state.location.pathname).toBe(nextSession);
    expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument();
    expect(useUiStore.getState().inspectorTabs).toHaveLength(2);
    fireEvent.click(screen.getByRole("tab", { name: text.filename }));
    expect(screen.getByRole("textbox", { name: "Edit report.txt" })).toHaveValue(textDraft);
  });

  it("saves both drafts in the original workspace before committing navigation", async () => {
    const router = await mountWithDrafts();
    let finish!: (result: Awaited<ReturnType<typeof writeArtifact>>) => void;
    const saving = new Promise<Awaited<ReturnType<typeof writeArtifact>>>((resolve) => { finish = resolve; });
    vi.mocked(writeArtifact).mockReturnValueOnce(saving);
    await act(async () => router.navigate(route(destination)));
    const confirm = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Save and close" }));

    expect(router.state.location.pathname).toBe(route(source));
    expect(within(confirm).getByRole("button", { name: "Discard changes" })).toBeDisabled();
    await act(async () => finish({ ok: true, path: text.path, size: 12 }));
    expect(writeArtifact).toHaveBeenNthCalledWith(1, text.path, text.root, source.cwd, textDraft);
    expect(writeArtifact).toHaveBeenNthCalledWith(2, notebook.path, notebook.root, source.cwd, expect.stringContaining(notebookDraft));
    expect(router.state.location.pathname).toBe(route(destination));
    expect(useUiStore.getState().inspectorTabs).toEqual([]);
    expect(screen.queryByRole("tablist", { name: "Open file previews" })).not.toBeInTheDocument();
  });

  it("keeps the original route and failed draft after a Notebook write fails", async () => {
    const router = await mountWithDrafts();
    vi.mocked(writeArtifact).mockResolvedValueOnce({ ok: true, path: text.path, size: 12 })
      .mockRejectedValueOnce(new Error("Notebook write failed"));
    await act(async () => router.navigate(route(destination)));
    const confirm = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Save and close" }));
    expect(await within(confirm).findByRole("alert")).toHaveTextContent("Some changes could not be saved.");
    expect(router.state.location.pathname).toBe(route(source));
    expect(useUiStore.getState().inspectorTabs.map(({ id }) => id)).toEqual([inspectorTabId(text), inspectorTabId(notebook)]);

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Notebook write failed");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Run code cell 1" })));
    expect(notebookRuntime.executeStreaming).toHaveBeenCalledWith(
      expect.any(String), source.cwd, "python", notebookDraft, source.sessionId, expect.any(Object), expect.any(Function),
    );
    expect(router.state.location.pathname).toBe(route(source));
  });

  it("expands a pending tab close to cover the workspace, then discards without saving", async () => {
    const router = await mountWithDrafts();
    act(() => useUiStore.getState().closeInspectorTab(inspectorTabId(text)));
    const confirm = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(within(confirm).queryByText(notebook.path)).not.toBeInTheDocument();
    await act(async () => router.navigate(route(destination)));

    expect(router.state.location.pathname).toBe(route(source));
    expect(within(confirm).getByText(notebook.path)).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(route(destination)));
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(useUiStore.getState().inspectorTabs).toEqual([]);
    expect(screen.queryByRole("tab", { name: notebook.path })).not.toBeInTheDocument();
  });

  it("waits for an existing close save before asking about remaining tabs", async () => {
    const router = await mountWithDrafts();
    let finish!: (result: Awaited<ReturnType<typeof writeArtifact>>) => void;
    vi.mocked(writeArtifact).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    act(() => useUiStore.getState().closeInspectorTab(inspectorTabId(text)));
    const confirm = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Save and close" }));
    await act(async () => router.navigate(route(destination)));
    expect(router.state.location.pathname).toBe(route(source));
    expect(within(confirm).getByRole("button", { name: "Cancel" })).toBeDisabled();

    await act(async () => finish({ ok: true, path: text.path, size: 12 }));
    expect(router.state.location.pathname).toBe(route(source));
    const remaining = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(within(remaining).getByText(notebook.path)).toBeInTheDocument();
    fireEvent.click(within(remaining).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(route(destination)));
    expect(writeArtifact).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().inspectorTabs).toEqual([]);
  });
});
