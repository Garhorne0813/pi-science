import { createRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FeedbackContext } from "../../components/feedback/feedback-context";
import { apiRequest } from "../../lib/client/api";
import i18n from "../../i18n";
import { ProjectsPage, sortProjects, WorkspaceCard } from "./ProjectsPage";
import { useUiStore } from "../../lib/ui";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

function Harness({ viewMode = "grid", togglePin = vi.fn() }: { viewMode?: "grid" | "list"; togglePin?: (path: string) => void }) {
  const [editingName, setEditingName] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  return (
    <>
      <WorkspaceCard
        w={{ name: "Climate Study", path: "/tmp/Climate Study", project_id: "project-1", session_count: 2, last_modified: "2026-09-10T00:00:00Z" }}
        pinned={new Set()}
        togglePin={togglePin}
        editingName={editingName}
        setEditingName={setEditingName}
        editValue={editValue}
        setEditValue={setEditValue}
        handleRename={vi.fn()}
        handleDelete={vi.fn()}
        nameInputRef={createRef<HTMLInputElement>()}
        navigate={vi.fn()}
        timeAgo={() => "recently"}
        viewMode={viewMode}
      />
      <LocationProbe />
    </>
  );
}

describe("WorkspaceCard", () => {
  it("opens the workspace through a native full-card link", () => {
    render(<MemoryRouter><Harness /></MemoryRouter>);

    const link = screen.getByRole("link", { name: "Open Climate Study" });
    expect(link).toHaveAttribute("href", "/workspace/%2Ftmp%2FClimate%20Study");

    fireEvent.click(link);
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/%2Ftmp%2FClimate%20Study");
  });

  it("keeps pinning separate from navigation in list mode", () => {
    const togglePin = vi.fn();
    render(<MemoryRouter><Harness viewMode="list" togglePin={togglePin} /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Pin to top" }));
    expect(togglePin).toHaveBeenCalledWith("/tmp/Climate Study");
    expect(screen.getByTestId("location")).toHaveTextContent("/");
  });
});

describe("sortProjects", () => {
  const projects = [
    { name: "Beta", path: "/beta", project_id: "2", session_count: 8, last_modified: "2026-09-01T10:00:00Z" },
    { name: "alpha", path: "/alpha", project_id: "1", session_count: 2, last_modified: "2026-09-12T10:00:00Z" },
    { name: "Gamma", path: "/gamma", project_id: "3", session_count: 5, last_modified: "2026-09-05T10:00:00Z" },
  ];
  it("sorts by activity without mutating the input", () => {
    expect(sortProjects(projects, "recent").map(p => p.name)).toEqual(["alpha", "Gamma", "Beta"]);
    expect(projects[0].name).toBe("Beta");
  });
  it("prefers actual activity over a newer root-directory modification", () => {
    const active = { ...projects[0], last_activity_at: "2026-09-20T10:00:00Z" };
    expect(sortProjects([projects[1], active], "recent")[0]).toBe(active);
  });
  it("sorts names and conversation count", () => {
    expect(sortProjects(projects, "name").map(p => p.name)).toEqual(["alpha", "Beta", "Gamma"]);
    expect(sortProjects(projects, "sessions").map(p => p.name)).toEqual(["Beta", "Gamma", "alpha"]);
  });
});

vi.mock("../../lib/client/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/client/api")>(),
  apiRequest: vi.fn(),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); useUiStore.setState({ settingsOpen: false, settingsScope: null }); });

describe("ProjectsPage loading", () => {
  function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
    render(
      <QueryClientProvider client={client}>
        <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
          <MemoryRouter><ProjectsPage /></MemoryRouter>
        </FeedbackContext.Provider>
      </QueryClientProvider>,
    );
    return client;
  }

  it("opens global settings from the header with no workspaces", async () => {
    vi.mocked(apiRequest).mockImplementation(async (path) => path === "/api/workspaces/pinned" ? { paths: [] } : []);
    useUiStore.setState({ settingsOpen: false, settingsScope: "/previous-workspace" });
    const client = renderPage();
    const settings = await screen.findByRole("button", { name: "Settings" });
    expect(screen.getByText(i18n.t("projects.emptyTitle"))).toBeInTheDocument();
    expect(settings).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(settings);
    expect(useUiStore.getState()).toMatchObject({ settingsOpen: true, settingsScope: null });
    expect(settings).toHaveAttribute("aria-expanded", "true");
    client.clear();
  });

  it("asks for a project name before creating it", async () => {
    vi.mocked(apiRequest).mockImplementation(async (path, options) => {
      if (path === "/api/workspaces/pinned") return { paths: [] };
      if (path === "/api/workspaces" && options?.method === "POST") return { name: "Materials", path: "/projects/Materials", project_id: "p1", session_count: 0, last_modified: "2026-11-23T00:00:00Z" };
      return [];
    });
    const client = renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: "New workspace" }))[0]);
    expect(screen.getByRole("dialog", { name: "Create project" })).toBeInTheDocument();
    expect(vi.mocked(apiRequest).mock.calls.some(([path, options]) => path === "/api/workspaces" && options?.method === "POST")).toBe(false);
    fireEvent.change(screen.getByRole("textbox", { name: "Project name" }), { target: { value: "Materials" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and open" }));
    await waitFor(() => expect(vi.mocked(apiRequest)).toHaveBeenCalledWith("/api/workspaces", expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "Materials" }) })));
    client.clear();
  });

  it("refreshes activity and reorders cards without leaving the page", async () => {
    const projects = [
      { name: "Alpha", path: "/alpha", project_id: "1", session_count: 0, last_modified: "2026-09-12T00:00:00Z" },
      { name: "Beta", path: "/beta", project_id: "2", session_count: 0, last_modified: "2026-09-01T00:00:00Z" },
    ];
    let scanned = false;
    vi.mocked(apiRequest).mockImplementation(async (path) => path === "/api/workspaces/pinned" ? { paths: [] } : projects.map(project => ({ ...project, last_activity_at: scanned && project.name === "Beta" ? "2026-09-20T00:00:00Z" : project.last_modified })));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const client = renderPage();
    const cards = () => screen.getAllByRole("link", { name: /^Open (Alpha|Beta)$/ }).map(link => link.getAttribute("aria-label"));
    await waitFor(() => expect(cards()).toEqual(["Open Alpha", "Open Beta"]));
    scanned = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(cards()).toEqual(["Open Beta", "Open Alpha"]));
    client.clear();
  });

  it("hides overview and empty states on API failure, then restores them after retry", async () => {
    let failed = true;
    vi.mocked(apiRequest).mockImplementation(async (path) => {
      if (path === "/api/workspaces/pinned") return { paths: [] };
      if (failed) throw new Error("Service unavailable");
      return [{ name: "Recovered", path: "/recovered", project_id: "1", session_count: 3, last_modified: "2026-09-01T00:00:00Z", last_activity_at: "2026-09-12T00:00:00Z" }];
    });
    const client = renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("projects.loadError"));
    for (const key of ["projects.totalProjects", "projects.totalSessions", "projects.pinnedProjects", "projects.startHere", "projects.emptyTitle"]) {
      expect(screen.queryAllByText(i18n.t(key)).filter(element => element.tagName !== "H1")).toHaveLength(0);
    }
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    failed = false;
    fireEvent.click(screen.getByRole("button", { name: i18n.t("common.refresh") }));
    expect(await screen.findByRole("link", { name: "Open Recovered" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getAllByText(i18n.t("projects.totalProjects")).some(element => element.tagName === "P")).toBe(true);
    client.clear();
  });

  it("shows an error instead of cached statistics when a refresh fails", async () => {
    vi.mocked(apiRequest).mockImplementation(async (path) => {
      if (path === "/api/workspaces/pinned") return { paths: [] };
      throw new Error("Service unavailable");
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["workspaces"], [{ name: "Cached", path: "/cached", project_id: "1", session_count: 3, last_modified: "2026-09-01T00:00:00Z" }]);
    renderPage(client);
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.queryAllByText(i18n.t("projects.totalProjects")).filter(element => element.tagName === "P")).toHaveLength(0);
    expect(screen.queryByRole("link", { name: "Open Cached" })).not.toBeInTheDocument();
    client.clear();
  });

  it("mounts zero closed action menus for 40 cards at rest, preserves trigger identity, and supports keyboard navigation", async () => {
    const forty = Array.from({ length: 40 }, (_, i) => ({
      name: `Project ${String(i + 1).padStart(2, "0")}`,
      path: `/projects/project-${i + 1}`,
      project_id: `p-${i + 1}`,
      session_count: i,
      last_modified: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`,
    }));
    vi.mocked(apiRequest).mockImplementation(async (path) => (path === "/api/workspaces/pinned" ? { paths: [] } : forty));
    const client = renderPage();
    await screen.findByRole("link", { name: "Open Project 01" });

    // Zero closed action menus across 40 project cards at rest (the single
    // page-level Astryx sort DropdownMenu keeps only its hidden popover shell).
    expect(screen.queryAllByRole("menu")).toHaveLength(0);
    expect(document.querySelectorAll('article [role="menu"], article [popover]')).toHaveLength(0);
    expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(0);

    const trigger = screen.getByRole("button", { name: "Manage Project 01" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Keyboard open with ArrowDown focuses the first menuitem without replacing the trigger node.
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = await screen.findByRole("menu", { name: "Manage Project 01" });
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Manage Project 01" })).toBe(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items).toHaveLength(3);
    expect(document.activeElement).toBe(items[0]);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);

    // Escape closes the shared menu and restores focus to the exact trigger button.
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
    expect(screen.getByRole("button", { name: "Manage Project 01" })).toBe(trigger);

    // Reopen via click and filter out the active card: menu closes cleanly.
    fireEvent.click(trigger);
    expect(await screen.findByRole("menu", { name: "Manage Project 01" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Project 40" } });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // Open menu on Project 40 and trigger Rename -> enters inline rename mode cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Manage Project 40" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Rename" })).toHaveValue("Project 40");

    // Cancel rename, verify pointercancel / drag-away never swallows next click, and Tab closes cleanly.
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Rename" }), { key: "Escape" });
    const trigger40 = screen.getByRole("button", { name: "Manage Project 40" });
    fireEvent.click(trigger40);
    const menu40 = await screen.findByRole("menu", { name: "Manage Project 40" });
    fireEvent.pointerDown(trigger40, { pointerId: 3 });
    fireEvent.pointerCancel(window, { pointerId: 3 });
    fireEvent.keyDown(menu40, { key: "Tab" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(trigger40);
    const menu40Again = await screen.findByRole("menu", { name: "Manage Project 40" });
    fireEvent.pointerDown(trigger40, { pointerId: 4 });
    fireEvent.pointerUp(window, { pointerId: 4 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.keyDown(menu40Again, { key: "Tab", shiftKey: true });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(trigger40);
    expect(await screen.findByRole("menu", { name: "Manage Project 40" })).toBeInTheDocument();

    client.clear();
  });
});
