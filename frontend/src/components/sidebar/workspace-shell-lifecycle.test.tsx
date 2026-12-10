import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectsLayout } from "../../app/layout/ProjectsLayout";
import { WorkspaceProvider } from "../../lib/workspace";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { FeedbackContext } from "../feedback/feedback-context";
import i18n from "../../i18n";

vi.mock("../../lib/memory", () => ({ useMemorySummary: () => ({ data: { pendingCount: 0 } }) }));

const feedback = { toast: vi.fn(), confirm: vi.fn(async () => true) };
let narrow = false;
let listeners = new Set<(event: MediaQueryListEvent) => void>();
function resize(width: number) { act(() => { vi.stubGlobal("innerWidth", width); narrow = width < 768; for (const listener of listeners) listener({ matches: narrow } as MediaQueryListEvent); }); }
function mount(initial = "/workspace/proj/research") {
  const router = createMemoryRouter([{ element: <WorkspaceProvider><ProjectsLayout /></WorkspaceProvider>, children: [
    { path: "/workspace/:cwd/research", element: <span>Main Research</span> },
    { path: "/workspace/:cwd/runs", element: <span>Main Runs</span> },
    { path: "/workspace/:cwd/files", element: <span>Main Files</span> },
    { path: "/workspace/:cwd/tools", element: <span>Main Tools</span> },
    { path: "/workspace/:cwd/memory", element: <span>Main Memory</span> },
  ] }], { initialEntries: [initial] });
  const view = render(<FeedbackContext.Provider value={feedback}><RouterProvider router={router} /></FeedbackContext.Provider>);
  return { ...view, router };
}
beforeEach(async () => {
  await i18n.changeLanguage("en");
  narrow = false;
  listeners = new Set();
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("matchMedia", (query: string) => ({ get matches() { return query.includes("767") && narrow; }, media: query, addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => { if (query.includes("767")) listeners.add(listener); }, removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener) }));
  useUiStore.setState({ contextPanelCollapsed: false, sidebarWidth: 299, inspectorOpen: false, inspectorTabs: [], settingsOpen: false });
  useRuntimeStore.setState({ cwd: "proj", sessions: [{ id: "a", cwd: "proj", name: "Loaded A" }], activeSessionId: "a", sessionsHasMore: true, sessionsLoading: false, loadSessions: vi.fn(async () => []) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps research history mounted across routes, collapse and breakpoint changes", async () => {
  const { container, router } = mount();
  const row = await screen.findByRole("button", { name: "Loaded A" });
  await act(async () => router.navigate("/workspace/proj/runs"));
  expect(screen.queryByRole("link", { name: "Executions" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
  expect(container.querySelector("aside")).toHaveAttribute("hidden");
  fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
  expect(screen.getByRole("button", { name: "Loaded A" })).toBe(row);
  resize(767);
  expect(container.querySelector("aside")).toHaveAttribute("hidden");
  fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
  resize(768);
  expect(screen.getByRole("button", { name: "Loaded A" })).toBe(row);
});

it("replaces old conversations after switching projects", async () => {
  const { router } = mount();
  await screen.findByRole("button", { name: "Loaded A" });
  await act(async () => router.navigate("/workspace/other/research"));
  act(() => useRuntimeStore.setState({ cwd: "other", sessions: [{ id: "b", cwd: "other", name: "Loaded B" }], activeSessionId: null, sessionsHasMore: false }));
  expect(screen.queryByRole("button", { name: "Loaded A" })).toBeNull();
  expect(screen.getByRole("button", { name: "Loaded B" })).toBeInTheDocument();
});

it("loads the conversation list when opening the Files page directly", async () => {
  const loadSessions = vi.fn(async (cwd = "proj") => {
    const sessions = [{ id: "a", cwd, name: "Loaded A" }];
    useRuntimeStore.setState({ cwd, sessions, sessionsLoaded: true });
    return sessions;
  });
  useRuntimeStore.setState({ sessions: [], sessionsLoaded: false, sessionsLoadError: null, loadSessions });
  const { router } = mount("/workspace/proj/files");
  expect(await screen.findByRole("button", { name: "Loaded A" })).toBeInTheDocument();
  expect(loadSessions).toHaveBeenCalledWith("proj");
  expect(router.state.location.pathname).toBe("/workspace/proj/files");
});

it("loads research history when opening Memory or Tools directly", async () => {
  const loadSessions = vi.fn(async (cwd = "proj") => {
    const sessions = [{ id: "a", cwd, name: "Loaded A" }];
    useRuntimeStore.setState({ cwd, sessions, sessionsLoaded: true });
    return sessions;
  });
  useRuntimeStore.setState({ sessions: [], sessionsLoaded: false, sessionsLoadError: null, loadSessions });
  mount("/workspace/proj/tools");
  expect(await screen.findByRole("button", { name: "Loaded A" })).toBeInTheDocument();
  expect(loadSessions).toHaveBeenCalledWith("proj");
});

it("shows a retryable history error instead of an empty list", async () => {
  const loadSessions = vi.fn(async () => []);
  useRuntimeStore.setState({ sessions: [], sessionsLoaded: false, sessionsLoading: false, sessionsLoadError: "offline", loadSessions });
  mount("/workspace/proj/memory");
  const error = await screen.findByRole("alert");
  expect(error).toHaveTextContent("Unable to load conversations");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(loadSessions).toHaveBeenCalledWith("proj");
});
