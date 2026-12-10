import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, createRoutesFromElements, MemoryRouter, Route, RouterProvider, Routes, useLocation, useNavigate } from "react-router-dom";
import { SidebarMainArea } from "../../components/sidebar/SidebarMainArea";
import userEvent from "@testing-library/user-event";
import { ProjectsLayout } from "./ProjectsLayout";
import { WorkspaceSessionList } from "../../components/sidebar/WorkspaceSessionList";
import { useUiStore } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { forgetResearchRoute, rememberResearchRoute } from "../../lib/conversation/research-return";
import { FeedbackContext } from "../../components/feedback/feedback-context";
import { WorkspaceProvider } from "../../lib/workspace";
import i18n from "../../i18n";
import type { SessionInfo } from "../../lib/client/types";

const pendingKnowledge = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../lib/memory", () => ({ useMemorySummary: () => ({ data: { pendingCount: pendingKnowledge.count } }) }));

vi.mock("../../components/sidebar/FileBrowser", () => ({
  FileBrowser: ({ conversationKey }: { conversationKey?: string }) =>
    <span data-reference-scope={conversationKey}>Embedded file tree</span>,
}));
vi.mock("../../components/inspector/InspectorTabs", async () => {
  const { PreviewFileTreeToggle } = await import("../../components/inspector/PreviewPaneControls");
  return { InspectorTabs: () => <><PreviewFileTreeToggle /><button>Inspector control</button></> };
});

function SidebarFixture() {
  return <SidebarMainArea cwd="proj" renderSessions={() => <WorkspaceSessionList cwd="proj" />} />;
}

function treeToggle() { return document.querySelector("[data-preview-tree-toggle]") as HTMLElement; }

function LocationProbe() {
  const location = useLocation();
  return <><span data-testid="path">{location.pathname}</span><span data-testid="location-state">{JSON.stringify(location.state)}</span></>;
}

function NavigationButton({ to, label }: { to: string; label: string }) {
  const navigate = useNavigate();
  return <button onClick={() => navigate(to)}>{label}</button>;
}

function session(id: string, name: string): SessionInfo {
  return { id, cwd: "proj", name, updated_at: new Date().toISOString() };
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  forgetResearchRoute("proj");
  useUiStore.getState().closeInspector();
  pendingKnowledge.count = 0;
  useUiStore.setState({ settingsOpen: false, settingsScope: null, contextPanelCollapsed: false, sidebarWidth: 240, fileTreeOpen: false, inspectorOpen: false });
  useRuntimeStore.setState({
    sessions: [],
    sessionsHasMore: false,
    sessionsLoading: false,
    loadMoreSessions: vi.fn(async () => 0),
    activeSessionId: null,
    cwd: "proj",
    loadSessions: vi.fn(async () => []),
    deleteSession: vi.fn(async () => undefined),
    createNewSession: vi.fn(async () => "created"),
    forkSession: vi.fn(async () => "forked"),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWorkspaceShell(initialEntry = "/workspace/proj/runs") {
  const router = createMemoryRouter(createRoutesFromElements(
    <>
      <Route path="/" element={<span data-testid="projects-home">Projects home</span>} />
      <Route path="/workspace/:cwd" element={<WorkspaceProvider><ProjectsLayout /></WorkspaceProvider>}>
        <Route index element={<LocationProbe />} />
        {["new", "session/:sessionId", "research", "runs", "memory", "files", "tools"].map((path) => (
          <Route key={path} path={path} element={<LocationProbe />} />
        ))}
      </Route>
    </>,
  ), { initialEntries: [initialEntry] });
  const view = render(<FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}><RouterProvider router={router} /></FeedbackContext.Provider>);
  return { ...view, router };
}

describe("single workspace sidebar", () => {
  it("uses one sidebar with a project switcher and research navigation", async () => {
    const { container } = renderWorkspaceShell();
    expect(await screen.findByRole("button", { name: "Switch project" })).toHaveTextContent("proj");
    expect(container.querySelector("[data-workspace-rail-slot]")).toBeNull();
    expect(screen.queryByRole("link", { name: "Conversations" })).toBeNull();
    expect(await screen.findByRole("button", { name: "New research" })).toHaveClass("h-nav");
    expect(screen.queryByRole("button", { name: "Files" })).toBeNull();
    expect(screen.getByRole("button", { name: "Research memory" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Research tools" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Executions" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);
    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings).toHaveClass("h-nav", "w-full", "text-left");
    expect(settings).not.toHaveClass("border-t", "pt-2");
    expect(settings.parentElement).toHaveClass("border-t", "pt-2");
  });

  it("returns from research memory to the source research on a second click", async () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    renderWorkspaceShell("/workspace/proj/session/s1");
    await screen.findByRole("button", { name: "Session A" });

    await userEvent.click(screen.getByRole("button", { name: "Research memory" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/memory");
    await userEvent.click(screen.getByRole("button", { name: "Research memory" }));
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/session/s1"));
  });

  it("returns from research tools to the source research on a second click", async () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    renderWorkspaceShell("/workspace/proj/session/s1");
    await screen.findByRole("button", { name: "Session A" });

    await userEvent.click(screen.getByRole("button", { name: "Research tools" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/tools");
    expect(screen.getByRole("button", { name: "Research tools" })).toHaveAttribute("aria-current", "page");
    await userEvent.click(screen.getByRole("button", { name: "Research tools" }));
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/session/s1"));
  });

  it("keeps the original research source across auxiliary pages", async () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    const { router } = renderWorkspaceShell("/workspace/proj/session/s1");
    await screen.findByRole("button", { name: "Session A" });

    await act(async () => { await router.navigate("/workspace/proj/memory"); });
    await act(async () => { await router.navigate("/workspace/proj/runs"); });
    await act(async () => { await router.navigate("/workspace/proj/memory"); });
    await userEvent.click(screen.getByRole("button", { name: "Research memory" }));
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/session/s1"));
  });

  it("shows pending Memory proposals in the primary navigation", async () => {
    pendingKnowledge.count = 2;
    renderWorkspaceShell();
    const memory = await screen.findByRole("button", { name: "Research memory (2 pending proposals)" });
    expect(memory).toHaveTextContent("2");
  });

  it.each(["memory", "runs"])("opens the file tree without leaving %s", async (page) => {
    const path = `/workspace/proj/${page}`;
    renderWorkspaceShell(path);

    await userEvent.click(treeToggle());

    expect(await screen.findByRole("region", { name: "Workspace file tree" })).toHaveTextContent("Embedded file tree");
    expect(screen.getByText("Embedded file tree")).not.toHaveAttribute("data-reference-scope");
    expect(screen.getByTestId("path").textContent).toBe(path);
  });

  it("toggles the file tree and closes the maximized pane when there are no preview tabs", async () => {
    renderWorkspaceShell();
    const tree = { name: "Workspace file tree" };

    expect(treeToggle()).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(treeToggle());
    expect(await screen.findByRole("region", tree)).toBeInTheDocument();
    expect(treeToggle()).toHaveAttribute("aria-pressed", "true");

    act(() => useUiStore.getState().setInspectorMaximized(true));
    await userEvent.click(treeToggle());
    expect(screen.queryByRole("region", tree)).not.toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Resize preview panel" })).not.toBeInTheDocument();
    expect(treeToggle()).toHaveAttribute("aria-pressed", "false");
    expect(useUiStore.getState()).toMatchObject({ inspectorOpen: false, inspectorMaximized: false });

    await userEvent.click(treeToggle());
    expect(await screen.findByRole("region", tree)).toBeInTheDocument();
    expect(treeToggle()).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the active preview mounted when the file tree closes", async () => {
    renderWorkspaceShell();
    await userEvent.click(treeToggle());
    await screen.findByRole("region", { name: "Workspace file tree" });
    act(() => useUiStore.getState().openInspector({
      variant: "file", path: "notes.md", filename: "notes.md", root: "workspace", cwd: "proj", content: "# Notes",
    }));
    const preview = await screen.findByRole("button", { name: "Inspector control" });
    const { inspectorTabs, activeInspectorTabId } = useUiStore.getState();

    act(() => useUiStore.getState().setFileTreeOpen(false));

    expect(screen.queryByRole("region", { name: "Workspace file tree" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Inspector control" })).toBe(preview);
    expect(useUiStore.getState()).toMatchObject({ inspectorOpen: true, inspectorTabs, activeInspectorTabId });
  });

  it("reopens the file tree after hiding the inspector", async () => {
    renderWorkspaceShell();
    const tree = { name: "Workspace file tree" };
    await userEvent.click(treeToggle());
    await screen.findByRole("region", tree);

    await userEvent.click(screen.getByRole("button", { name: "Hide preview panel" }));
    expect(useUiStore.getState().fileTreeOpen).toBe(true);
    expect(screen.queryByRole("region", tree)).not.toBeInTheDocument();
    expect(treeToggle()).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(treeToggle());
    expect(await screen.findByRole("region", tree)).toBeInTheDocument();
    expect(treeToggle()).toHaveAttribute("aria-pressed", "true");
  });

  it("hides the embedded tree on the standalone Files route", async () => {
    renderWorkspaceShell("/workspace/proj/files");
    expect(document.querySelector("[data-preview-tree-toggle]")).toBeNull();
    expect(screen.queryByRole("region", { name: "Workspace file tree" })).not.toBeInTheDocument();
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/files");
  });

  it.each([
    ["/new", "proj\0\0default"],
    ["/session/s1", "s1"],
    ["/session/s1?view=runs", "s1"],
  ])("scopes references on %s to its composer", async (suffix, scope) => {
    renderWorkspaceShell(`/workspace/proj${suffix}`);
    await userEvent.click(treeToggle());
    expect(await screen.findByText("Embedded file tree")).toHaveAttribute("data-reference-scope", scope);
  });

  it.each(["/memory", "/runs", "/tools"])("scopes references on %s to the source research", async (suffix) => {
    rememberResearchRoute("proj", { cwd: "proj", path: "/workspace/proj/session/s1", sessionId: "s1" });
    renderWorkspaceShell(`/workspace/proj${suffix}`);
    await userEvent.click(treeToggle());
    expect(await screen.findByText("Embedded file tree")).toHaveAttribute("data-reference-scope", "s1");
  });

  it("collapses to one explicit toggle and restores the same sidebar", async () => {
    const { container } = renderWorkspaceShell();
    fireEvent.click(await screen.findByRole("button", { name: "Collapse sidebar" }));
    expect(container.querySelector("aside")).toHaveAttribute("hidden");
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    const slot = container.querySelector("[data-workspace-sidebar-toggle-slot]");
    expect(slot).toHaveClass("w-12", "absolute", "md:relative", "md:shrink-0");
    expect(slot).toContainElement(expand);
    expect(expand).toHaveClass("absolute");
    expect(expand).not.toHaveClass("fixed");
    fireEvent.click(expand);
    expect(container.querySelector("aside")).not.toHaveAttribute("hidden");
    expect(screen.getByRole("button", { name: "Switch project" })).toBeInTheDocument();
  });

  it("opens a durable blank URL without creating a session", async () => {
    renderWorkspaceShell("/workspace/proj/session/s1");
    fireEvent.click(screen.getByRole("button", { name: "New research" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/new");
    expect(useRuntimeStore.getState().createNewSession).not.toHaveBeenCalled();
  });
});

describe("WorkspaceSessionList", () => {
  // The real layout stays mounted across /workspace/:cwd ↔
  // /workspace/:cwd/session/:id navigation (the session list lives in the
  // layout, the route only swaps the Outlet content), so both routes render
  // the list next to a path probe — exactly like the production tree.
  function renderList(initialEntry = "/workspace/proj/session/s1", confirm = async () => true) {
    return render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm }}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route
              path="/workspace/:cwd"
              element={<><SidebarFixture /><LocationProbe /></>}
            />
            <Route
              path="/workspace/:cwd/session/:sessionId"
              element={<><SidebarFixture /><LocationProbe /></>}
            />
            <Route
              path="/workspace/:cwd/new"
              element={<><SidebarFixture /><LocationProbe /></>}
            />
            <Route
              path="/workspace/:cwd/files"
              element={<><SidebarFixture /><LocationProbe /></>}
            />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>,
    );
  }

  function rowFor(name: string): HTMLElement {
    const button = screen.getByRole("button", { name });
    const row = button.closest("div.group");
    if (!row) throw new Error(`session row for ${name} not found`);
    return row as HTMLElement;
  }

  async function deleteConversation(name: string) {
    await userEvent.click(screen.getByRole("button", { name: `Manage research: ${name}` }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete research" }));
  }

  it("marks the active session with an accent dot and hides the placeholder dots", () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A"), session("s2", "Session B")], activeSessionId: "s1" });
    renderList();

    const activeDot = rowFor("Session A").querySelector("span[aria-hidden]");
    expect(activeDot?.className).toContain("bg-accent");
    const inactiveDot = rowFor("Session B").querySelector("span[aria-hidden]");
    expect(inactiveDot?.className).not.toContain("bg-accent");
    expect(inactiveDot?.className).toContain("bg-transparent");
    expect(rowFor("Session A")).toHaveClass("bg-surface-selected");
    expect(screen.getByRole("button", { name: "Session A" })).toHaveAttribute("aria-current", "page");
  });

  it("runtime connected session on Runs has a dot but no URL-current selection", async () => { useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" }); renderWorkspaceShell(); const button = await screen.findByRole("button", { name: "Session A" }); expect(button).not.toHaveAttribute("aria-current"); expect(button).not.toHaveClass("font-medium"); expect(rowFor("Session A")).not.toHaveClass("bg-surface-selected"); expect(rowFor("Session A").querySelector("span[aria-hidden]")).toHaveClass("bg-accent"); });

  it("URL-current session selects independently from the runtime connection", () => { useRuntimeStore.setState({ sessions: [session("s1", "Session A"), session("s2", "Session B")], activeSessionId: "s2" }); renderList(); expect(screen.getByRole("button", { name: "Session A" })).toHaveAttribute("aria-current", "page"); expect(rowFor("Session A")).toHaveClass("bg-surface-selected"); expect(rowFor("Session A").querySelector("span[aria-hidden]")).toHaveClass("bg-transparent"); expect(screen.getByRole("button", { name: "Session B" })).not.toHaveAttribute("aria-current"); expect(rowFor("Session B")).not.toHaveClass("bg-surface-selected"); expect(rowFor("Session B").querySelector("span[aria-hidden]")).toHaveClass("bg-accent"); });

  it("confirms deletion with FeedbackProvider and leaves sessions intact on cancel", async () => { const confirm = vi.fn(async () => false); useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" }); renderList("/workspace/proj/session/s1", confirm); await deleteConversation("Session A"); expect(confirm).toHaveBeenCalledWith({ title: "Delete research", message: "“Session A” will be permanently deleted. This cannot be undone.", confirmLabel: "Delete", destructive: true }); expect(useRuntimeStore.getState().deleteSession).toHaveBeenCalledTimes(0); expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/session/s1"); expect(screen.getByRole("button", { name: "Session A" })).toBeInTheDocument(); });

  it("abandons a confirmed delete when the workspace switched while the dialog was open", async () => {
    let approve: (value: boolean) => void = () => undefined;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { approve = resolve; }));
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    renderList("/workspace/proj/session/s1", confirm);
    await deleteConversation("Session A");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(useRuntimeStore.getState().deleteSession).toHaveBeenCalledTimes(0);
    // The confirmation dialog lives outside the router, so it survives the switch.
    useRuntimeStore.setState({ cwd: "other", sessions: [session("b1", "Session B")], activeSessionId: null });
    await act(async () => { approve(true); });
    expect(useRuntimeStore.getState().deleteSession).toHaveBeenCalledTimes(0);
  });

  it("renders every loaded page and offers loading for older conversations", () => {
    const loadMoreSessions = vi.fn(async () => 0);
    useRuntimeStore.setState({
      sessions: Array.from({ length: 35 }, (_, index) => session(`s${index}`, `Session ${index}`)),
      sessionsHasMore: true,
      sessionsLoading: false,
      loadMoreSessions,
    });
    renderList();

    expect(screen.getByRole("button", { name: "Session 34" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load older conversations" }));
    expect(loadMoreSessions).toHaveBeenCalledTimes(1);
  });

  it("loads sessions for the Files route when the list is empty", async () => {
    const loadSessions = vi.fn(async () => []);
    useRuntimeStore.setState({ sessions: [], loadSessions });
    renderList("/workspace/proj/files");

    await waitFor(() => expect(loadSessions).toHaveBeenCalledWith("proj"));
  });

  it("loads sessions for a direct conversation route when the list is empty", async () => {
    const loadSessions = vi.fn(async () => [session("s1", "Session A")]);
    useRuntimeStore.setState({ sessions: [], activeSessionId: "s1", loadSessions });
    renderList("/workspace/proj/session/s1");

    await waitFor(() => expect(loadSessions).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/session/s1");
  });

  it("loads the Files route after navigation when the session list is still empty", async () => {
    const loadSessions = vi.fn(async () => []);
    useRuntimeStore.setState({ loadSessions });
    render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter initialEntries={["/workspace/proj"]}>
          <Routes>
            <Route
              path="/workspace/:cwd"
              element={<><SidebarFixture /><NavigationButton to="/workspace/proj/files" label="Go files" /><LocationProbe /></>}
            />
            <Route
              path="/workspace/:cwd/files"
              element={<><SidebarFixture /><LocationProbe /></>}
            />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>,
    );

    await waitFor(() => expect(loadSessions).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Go files" }));
    expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/files");
    await waitFor(() => expect(loadSessions).toHaveBeenCalledTimes(2));
  });

  it("lands on the blank workspace after deleting the active session without creating a new one", async () => {
    const loadSessions = vi.fn(async () => [session("s2", "Session B")]);
    useRuntimeStore.setState({
      sessions: [session("s1", "Session A"), session("s2", "Session B")],
      activeSessionId: "s1",
      loadSessions,
      deleteSession: vi.fn(async () => {
        useRuntimeStore.setState({ sessions: [session("s2", "Session B")], activeSessionId: null });
      }),
    });
    renderList();

    await deleteConversation("Session A");

    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/workspace/proj"));
    expect(screen.getByTestId("location-state").textContent).toBe('{"landingIntent":{"kind":"active-session-deleted","cwd":"proj"}}');
    const createNewSession = useRuntimeStore.getState().createNewSession as ReturnType<typeof vi.fn>;
    expect(createNewSession).not.toHaveBeenCalled();
    expect(loadSessions).toHaveBeenCalled();
    // Other sessions still exist, but the suppression keeps the landing blank
    // (no auto-nav pull-back into the most recent session).
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByTestId("path").textContent).toBe("/workspace/proj");
    expect(screen.getByRole("button", { name: "Session B" })).toBeInTheDocument();
  });

  it("auto-opens the most recent session on a normal first entry to the workspace root", async () => {
    useRuntimeStore.setState({
      sessions: [],
      activeSessionId: null,
      loadSessions: vi.fn(async () => [session("s1", "Session A"), session("s2", "Session B")]),
    });
    render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter initialEntries={["/workspace/proj"]}>
          <Routes>
            <Route path="/workspace/:cwd" element={<><SidebarFixture /><LocationProbe /></>} />
            <Route path="/workspace/:cwd/session/:sessionId" element={<><SidebarFixture /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>,
    );

    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/session/s1"));
  });

  it("keeps the blank landing after New Session instead of bouncing to the latest session", async () => {
    const loadSessions = vi.fn(async () => [session("s1", "Session A"), session("s2", "Session B")]);
    useRuntimeStore.setState({
      sessions: [session("s1", "Session A"), session("s2", "Session B")],
      activeSessionId: null,
      loadSessions,
    });
    renderList();

    fireEvent.click(screen.getByRole("button", { name: "New research" }));

    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/new"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/new");
  });

  it("renders one prominent New research action in the sidebar", () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    renderList();

    const button = screen.getByRole("button", { name: "New research" });
    expect(button).toHaveClass("h-nav", "font-medium", "text-text");
    expect(button).not.toHaveClass("h-new-session");
    expect(screen.getAllByRole("button", { name: "New research" })).toHaveLength(1);
  });

  it("reveals session actions when the row receives keyboard focus", () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    renderList();

    const row = rowFor("Session A");
    expect(row.className).toContain("focus-within:bg-surface-hover");
    const menuButton = screen.getByRole("button", { name: "Manage research: Session A" });
    expect(menuButton.className).toContain("group-focus-within:opacity-100");
  });

  it("does not let a repeated New Session click at root suppress the next normal root entry", async () => {
    const loadSessions = vi.fn(async () => []);
    useRuntimeStore.setState({
      sessions: [session("s1", "Session A")],
      activeSessionId: null,
      loadSessions,
    });
    render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter initialEntries={["/workspace/proj"]}>
          <NavigationButton to="/" label="Go projects" />
          <NavigationButton to="/workspace/proj" label="Go workspace" />
          <Routes>
            <Route path="/" element={<LocationProbe />} />
            <Route path="/workspace/:cwd" element={<><SidebarFixture /><LocationProbe /></>} />
            <Route path="/workspace/:cwd/new" element={<><SidebarFixture /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>,
    );

    await waitFor(() => expect(loadSessions).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New research" }));
    fireEvent.click(screen.getByRole("button", { name: "New research" }));

    fireEvent.click(screen.getByRole("button", { name: "Go projects" }));
    expect(screen.getByTestId("path").textContent).toBe("/");
    fireEvent.click(screen.getByRole("button", { name: "Go workspace" }));

    await waitFor(() => expect(loadSessions).toHaveBeenCalledTimes(2));
  });


  it("keeps research history mounted while toggling the file tree", async () => {
    const loadSessions = vi.fn(async () => []);
    useRuntimeStore.setState({ sessions: [session("s1", "Protein study"), session("s2", "Genome study")], activeSessionId: "s1", sessionsHasMore: true, loadSessions });
    renderWorkspaceShell("/workspace/proj/session/s1");
    const row = await screen.findByRole("button", { name: "Protein study" });
    expect(screen.getByRole("button", { name: "Genome study" })).toBeInTheDocument();
    await userEvent.click(treeToggle());
    expect(row).toBeInTheDocument();
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/session/s1");
    expect(useUiStore.getState()).toMatchObject({ fileTreeOpen: true, inspectorOpen: true });
    expect(screen.getByRole("button", { name: "Protein study" })).toBe(row);
    await userEvent.click(treeToggle());
    expect(useUiStore.getState().fileTreeOpen).toBe(false);
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/session/s1");
    expect(screen.getByRole("button", { name: "Protein study" })).toBe(row);
    expect(loadSessions).not.toHaveBeenCalled();
    act(() => useRuntimeStore.setState({ sessions: [...useRuntimeStore.getState().sessions, session("s3", "Protein follow-up")] }));
    expect(screen.getByRole("button", { name: "Protein follow-up" })).toBeInTheDocument();
  });

  it("closes the narrow drawer when navigating from it", async () => {
    vi.stubGlobal("innerWidth", 375);
    useUiStore.setState({ contextPanelCollapsed: false });
    renderList();
    await userEvent.click(screen.getByRole("button", { name: "New research" }));
    expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/new");
    expect(useUiStore.getState().contextPanelCollapsed).toBe(true);
  });

  it("supports keyboard menu navigation, Escape focus return, and fork", async () => {
    useRuntimeStore.setState({ sessions: [session("s1", "Session A")], activeSessionId: "s1" });
    renderList();
    const trigger = screen.getByRole("button", { name: "Manage research: Session A" });
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    const renameItem = await screen.findByRole("menuitem", { name: "Rename research" });
    await waitFor(() => expect(renameItem).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Regenerate research title with AI" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Delete research" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    // Fork sits third, after rename and regenerate: reopen, move twice, activate.
    await userEvent.keyboard("{Enter}");
    const reopenedFirst = await screen.findByRole("menuitem", { name: "Rename research" });
    await waitFor(() => expect(reopenedFirst).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await waitFor(() => expect(useRuntimeStore.getState().forkSession).toHaveBeenCalledWith("s1"));
    // Calling the async fork action precedes its resolved result and navigation.
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/workspace/proj/session/forked"));
  });

  it("does not replace Runs after an in-flight connected-session delete", async () => { let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); useRuntimeStore.setState({ sessions: [session("s1", "Session A"), session("s2", "Session B")], activeSessionId: "s1", deleteSession: vi.fn(async () => { await gate; useRuntimeStore.setState({ sessions: [session("s2", "Session B")], activeSessionId: null }); }) }); const view = renderWorkspaceShell("/workspace/proj/session/s1"); await screen.findByRole("button", { name: "Session A" }); await deleteConversation("Session A"); await act(async () => { await view.router.navigate("/workspace/proj/runs", { state: { currentSessionId: "s1" } }); }); await act(async () => { release(); await gate; }); expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/runs"); expect(JSON.parse(screen.getByTestId("location-state").textContent!)).toEqual({ currentSessionId: "s1" }); });

  it("does not kick the user out of a session they opened while the delete was in flight", async () => {
    let releaseDelete!: () => void;
    const gate = new Promise<void>((resolve) => { releaseDelete = resolve; });
    useRuntimeStore.setState({
      sessions: [session("s1", "Session A"), session("s2", "Session B")],
      activeSessionId: "s1",
      deleteSession: vi.fn(async () => {
        await gate;
        useRuntimeStore.setState({ sessions: [session("s2", "Session B")], activeSessionId: "s2" });
      }),
    });
    renderList();

    await deleteConversation("Session A");
    // The delete is in flight; the user switches to the other session.
    fireEvent.click(screen.getByRole("button", { name: "Session B" }));
    expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/session/s2");

    await act(async () => {
      releaseDelete();
      await gate;
    });

    // Still on the session the user switched to — no landing, no new session.
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/workspace/proj/session/s2"));
    const createNewSession = useRuntimeStore.getState().createNewSession as ReturnType<typeof vi.fn>;
    expect(createNewSession).not.toHaveBeenCalled();
  });
});

describe("ProjectsLayout workbench navigation", () => {
  it("hides the sidebar on the home page and restores it when entering a workspace", async () => {
    useUiStore.setState({ contextPanelCollapsed: false, inspectorOpen: false, inspectorTabs: [] });
    const router = createMemoryRouter(createRoutesFromElements(
      <Route path="/" element={<WorkspaceProvider><ProjectsLayout /></WorkspaceProvider>}>
        <Route index element={<NavigationButton to="/workspace/proj" label="Enter workspace" />} />
        <Route path="workspace/:cwd" element={<NavigationButton to="/" label="Return home" />} />
      </Route>,
    ));
    const { container } = render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <RouterProvider router={router} />
      </FeedbackContext.Provider>,
    );
    expect(container.querySelector("aside")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Primary navigation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Enter workspace" }));
    await waitFor(() => expect(container.querySelector("aside")).toBeInTheDocument());
    expect(await screen.findByRole("button", { name: i18n.t("conversation.newSession") })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Return home" }));
    await waitFor(() => expect(container.querySelector("aside")).toBeNull());
    expect(screen.queryByRole("navigation", { name: "Primary navigation" })).toBeNull();
  });
});
