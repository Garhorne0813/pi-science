import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { queryClient } from "../../lib/client/query-client";
import { slashCommandsQuery } from "../../lib/conversation/slash-commands";
import i18n from "../../i18n";
import { SkillsTab } from "./SkillsTab";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const calls: Array<{ url: string; method: string; body?: unknown }> = [];

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
  if (method === "GET" && (url === "/api/settings/skills" || url.startsWith("/api/settings/skills?cwd="))) {
    return Promise.resolve(jsonResponse({
      skills: [
        { skill_id: "builtin-1", name: "alpha", description: "Builtin alpha", source: "builtin", enabled: true, writable: false, effective: true, validation: { valid: true } },
        { skill_id: "project-1", name: "beta", description: "Project beta", source: "project", workspace: "/tmp/ws", enabled: true, writable: true, effective: true, validation: { valid: true } },
      ],
      configured: false,
      workspaces: ["/tmp/ws"],
    }));
  }
  if (url.startsWith("/api/settings/skills?cwd=") && method === "POST") {
    return Promise.resolve(jsonResponse({ ok: true, skill: { name: "new-skill", source: "project" } }));
  }
  if (url.startsWith("/api/settings/skills/project-1?cwd=") && method === "DELETE") {
    return Promise.resolve(jsonResponse({ ok: true, name: "beta" }));
  }
  if (url.startsWith("/api/settings/skills/project-1?cwd=") && method === "PUT") {
    return Promise.resolve(jsonResponse({ ok: true, skill: { name: "beta", source: "project" } }));
  }
  if (url.startsWith("/api/settings/skills/toggle") && method === "PUT") {
    return Promise.resolve(jsonResponse({ ok: true, configured: false }));
  }
  if (url.startsWith("/api/settings/skills/upload/preview?cwd=")) {
    return Promise.resolve(jsonResponse({
      ok: true,
      candidates: [{ name: "uploaded-skill", root_path: ".", description: "Uploaded skill", files: [{ path: "SKILL.md", size: 10 }] }],
    }));
  }
  if (url.startsWith("/api/settings/skills/upload/import?cwd=")) {
    return Promise.resolve(jsonResponse({ ok: true, skill: { name: "uploaded-skill", source: "project" } }));
  }
  if (url === "/api/settings/skills/import-github/preview") {
    return Promise.resolve(jsonResponse({
      ok: true,
      candidates: [{ name: "github-skill", root_path: "github-skill", description: "GitHub skill", files: [{ path: "SKILL.md", size: 10 }] }],
    }));
  }
  if (url.startsWith("/api/settings/skills/import-github/import?cwd=")) {
    return Promise.resolve(jsonResponse({ ok: true, imported: [{ name: "github-skill", source: "project" }], skipped: [] }));
  }
  if (url.startsWith("/api/settings/skills/project-1/content?cwd=")) {
    return Promise.resolve(jsonResponse({ content: "# Beta\n\nBody" }));
  }
  if (url.startsWith("/api/composer/commands?")) {
    return Promise.resolve(jsonResponse({ commands: [{ name: "skill:beta", description: "Project beta", source: "skill" }] }));
  }
  return Promise.resolve(jsonResponse({ error: `unhandled ${method} ${url}` }, 404));
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => defaultFetch(String(input), init));

function renderTab(cwd: string | null) {
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <SkillsTab workspaceCwd={cwd} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  cleanup();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init = {}) => defaultFetch(String(input), init));
  calls.length = 0;
  vi.stubGlobal("fetch", fetchMock);
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SkillsTab", () => {
  it("groups actual sources and reveals descriptions, validation and project actions on demand", async () => {
    renderTab("/tmp/ws");
    const builtin = await screen.findByRole("region", { name: "Built-in Skills" });
    const project = screen.getByRole("region", { name: "Project Skills" });
    expect(within(builtin).getByText("alpha")).toBeVisible();
    expect(within(project).getByText("beta")).toBeVisible();
    expect(screen.queryByText("Project beta")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit beta" })).not.toBeInTheDocument();

    fireEvent.click(within(project).getByRole("button", { name: "Show details for beta" }));
    expect(within(project).getByText("Project beta")).toBeVisible();
    expect(within(project).getByText("Validated")).toBeVisible();
    expect(within(project).getByRole("button", { name: "Edit beta" })).toBeEnabled();
    fireEvent.click(within(builtin).getByRole("button", { name: "Show details for alpha" }));
    expect(within(builtin).queryByRole("button", { name: "Edit alpha" })).not.toBeInTheDocument();
  });

  it("offers a card view with real source, scope, dependency and availability metadata", async () => {
    const skills = [
      {
        skill_id: "project-1",
        name: "beta",
        description: "Project beta",
        source: "project",
        workspace: "/tmp/ws",
        enabled: true,
        writable: true,
        effective: true,
        validation: { valid: true },
        requirements: [{ name: "python" }, { name: "pandas", optional: true }],
      },
    ];
    fetchMock.mockImplementation(async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/skills?cwd=") && (init.method ?? "GET") === "GET") {
        return jsonResponse({ configured: false, workspaces: ["/tmp/ws"], skills });
      }
      if (url.startsWith("/api/skills/project-1/readiness")) {
        return jsonResponse({
          skill_id: "project-1",
          ready: true,
          requirements: [
            { name: "python", kind: "binary", optional: false, status: "ready" },
            { name: "pandas", kind: "package", optional: true, status: "ready" },
          ],
        });
      }
      return defaultFetch(url, init);
    });
    renderTab("/tmp/ws");

    fireEvent.click(await screen.findByRole("button", { name: "Card view" }));
    const project = screen.getByRole("region", { name: "Project Skills" });
    expect(within(project).getByRole("heading", { name: "beta" })).toBeVisible();
    expect(within(project).getByText("Project beta")).toBeVisible();
    expect(within(project).getByText("Project")).toBeVisible();
    expect(within(project).getByText("/tmp/ws")).toBeVisible();
    expect(within(project).getByText("2 dependencies")).toBeVisible();
    expect(within(project).getByText("Effective")).toBeVisible();
    expect(within(project).getByRole("switch", { name: "Enable beta" })).toBeChecked();

    fireEvent.click(within(project).getByRole("button", { name: "Show details for beta" }));
    expect(within(project).getByRole("button", { name: "Edit beta" })).toBeEnabled();
    expect(await within(project).findByText("All required dependencies satisfied")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "List view" }));
    expect(screen.getByRole("button", { name: "Show details for beta" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Skill view" })).toBeInTheDocument();
  });

  it("keeps the focused skill and its details together during optimistic reorder, rollback and reset", async () => {
    const user = userEvent.setup();
    const skills = [
      { name: "tool-10", skill_id: "a", description: "Ten", source: "project" },
      { name: "a-1", skill_id: "b", description: "Disabled", source: "project", enabled: false },
      { name: "tool-2", skill_id: "c", description: "Two", source: "project", enabled: true },
      { name: "builtin", skill_id: "d", description: "Builtin", source: "builtin", enabled: false },
    ];
    let configured = true;
    let finish!: (response: Response) => void;
    let write = new Promise<Response>((resolve) => { finish = resolve; });
    fetchMock.mockImplementation(async (input, init = {}) => {
      if (String(input).startsWith("/api/settings/skills/toggle?cwd=")) return write;
      if (init.method === "DELETE") {
        for (const skill of skills) skill.enabled = true;
        configured = false;
        return jsonResponse({ configured });
      }
      if (String(input).startsWith("/api/settings/skills?cwd=")) return jsonResponse({ skills, configured });
      return defaultFetch(String(input), init);
    });
    renderTab("/tmp/ws");
    const project = await screen.findByRole("region", { name: "Project Skills" });
    const order = () => within(project).getAllByRole("switch").map((item) => item.closest("li")?.querySelector("button")?.textContent);
    expect(order()).toEqual(["tool-2", "tool-10", "a-1"]);
    await user.click(within(project).getByRole("button", { name: "Show details for tool-2" }));

    const toggle = within(project).getByRole("switch", { name: "Enable tool-2" });
    toggle.focus();
    await user.keyboard(" ");
    await waitFor(() => expect(order()).toEqual(["tool-10", "a-1", "tool-2"]));
    expect(toggle).toHaveFocus();
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(within(toggle.closest("li")!).getByText("Two")).toBeVisible();

    await act(async () => finish(jsonResponse({ error: "Update failed" }, 409)));
    expect(await screen.findByText("Update failed")).toHaveAttribute("role", "alert");
    expect(order()).toEqual(["tool-2", "tool-10", "a-1"]);
    expect(toggle).toBeChecked();
    expect(toggle).toHaveFocus();

    write = new Promise<Response>((resolve) => { finish = resolve; });
    await user.keyboard(" ");
    skills[2].enabled = false;
    await act(async () => finish(jsonResponse({ configured })));
    await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled"));
    expect(order()).toEqual(["tool-10", "a-1", "tool-2"]);

    await user.click(screen.getByRole("button", { name: "Reset to auto-discover" }));
    await waitFor(() => expect(order()).toEqual(["a-1", "tool-2", "tool-10"]));
    expect(screen.getByRole("switch", { name: "Enable builtin" })).toBeChecked();
  });

  it("reorders and rolls back all copies of a skill when its shared setting changes", async () => {
    const skills = [
      { name: "alpha", skill_id: "user-alpha", source: "user" },
      { name: "beta", skill_id: "user-beta", source: "user" },
      { name: "alpha", skill_id: "project-alpha", source: "project" },
      { name: "beta", skill_id: "project-beta", source: "project" },
    ];
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    fetchMock.mockImplementation((input, init = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/skills?cwd=")) return Promise.resolve(jsonResponse({ skills }));
      if (url.startsWith("/api/settings/skills/toggle?cwd=")) return pending;
      return defaultFetch(url, init);
    });

    renderTab("/tmp/ws");
    const regions = [
      await screen.findByRole("region", { name: "User Skills" }),
      screen.getByRole("region", { name: "Project Skills" }),
    ];
    const orderedSwitches = () => regions.map((region) => within(region).getAllByRole("switch"));
    const userCopy = within(regions[0]).getByRole("switch", { name: "Enable alpha" });
    expect(screen.getByText(/Skills with the same name share one setting/)).toBeVisible();
    fireEvent.click(userCopy);
    await waitFor(() => {
      for (const [first, second] of orderedSwitches()) {
        expect(first).toHaveAccessibleName("Enable beta");
        expect(second).toHaveAccessibleName("Enable alpha");
        expect(second).not.toBeChecked();
      }
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/settings/skills/toggle?cwd=%2Ftmp%2Fws", expect.objectContaining({
      method: "PUT", body: JSON.stringify({ name: "alpha", enabled: false }),
    }));

    await act(async () => finish(jsonResponse({ error: "Update failed" }, 409)));
    expect(await screen.findByText("Update failed")).toBeVisible();
    for (const [first] of orderedSwitches()) {
      expect(first).toHaveAccessibleName("Enable alpha");
      expect(first).toBeChecked();
    }
  });

  it("reports a missing requirement after the dependency check", async () => {
    fetchMock.mockImplementation(async (input, init = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/skills?cwd=")) return jsonResponse({
        skills: [{ name: "beta", skill_id: "project-1", description: "Project beta", source: "project", requirements: [{ name: "required-cli" }] }],
      });
      if (url.startsWith("/api/skills/project-1/readiness")) return jsonResponse({
        skill_id: "project-1", ready: false, requirements: [{ name: "required-cli", kind: "cli", status: "missing", optional: false }],
      });
      return defaultFetch(url, init);
    });
    renderTab("/tmp/ws");
    const disclosure = await screen.findByRole("button", { name: "Show details for beta" });
    expect(screen.queryByText("Needs dependencies")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/readiness"))).toBe(false);
    fireEvent.click(disclosure);
    expect(await screen.findByText("Missing required dependencies")).toBeVisible();
    expect(disclosure).toHaveAccessibleDescription("Needs dependencies");
    expect(screen.getByText("required-cli")).toBeVisible();
  });

  it("retains repeated installations and shadow status in the global list", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({
      skills: [
        { skill_id: "builtin", name: "review", source: "builtin", writable: false, effective: false, enabled: true },
        { skill_id: "user", name: "review", source: "user", writable: true, effective: true, enabled: true },
        { skill_id: "local", name: "review", source: "project", workspace: "/local", writable: true, effective: true, enabled: true },
        { skill_id: "other", name: "review", source: "project", workspace: "/other", writable: true, effective: true, enabled: true },
      ],
      workspaces: ["/local", "/other"],
    }));
    renderTab(null);

    const builtin = within(await screen.findByRole("region", { name: i18n.t("skills.builtin") }));
    const user = within(screen.getByRole("region", { name: i18n.t("skills.user") }));
    const project = within(screen.getByRole("region", { name: i18n.t("skills.project") }));
    fireEvent.click(builtin.getByRole("button", { name: "Show details for review" }));
    fireEvent.click(user.getByRole("button", { name: "Show details for review" }));
    expect(builtin.getByRole("button", { name: "View review" })).toBeInTheDocument();
    expect(builtin.queryByRole("button", { name: "Delete review" })).toBeNull();
    expect(user.getByRole("button", { name: "Delete review" })).toBeInTheDocument();
    expect(builtin.getByText(i18n.t("skills.shadowed"))).toBeInTheDocument();
    expect(project.getByText("/local")).toBeInTheDocument();
    expect(project.getByText("/other")).toBeInTheDocument();
    expect(project.getAllByText("Effective")).toHaveLength(2);
  });

  it("previews the selected project copy and deletes a user copy by ID from global settings", async () => {
    fetchMock.mockImplementation(async (input, init = {}) => {
      const url = String(input);
      if (url === "/api/settings/skills") return jsonResponse({ skills: [
        { skill_id: "user-review", name: "review", source: "user", writable: true },
        { skill_id: "project-review", name: "review", source: "project", workspace: "/other", writable: true },
      ] });
      if (url === "/api/settings/skills/project-review/content?cwd=%2Fother") return jsonResponse({ content: "Other project copy" });
      if (url === "/api/settings/skills/user-review?scope=user" && init.method === "DELETE") return jsonResponse({ ok: true });
      return defaultFetch(url, init);
    });
    renderTab(null);
    const project = within(await screen.findByRole("region", { name: "Project Skills" }));
    fireEvent.click(project.getByRole("button", { name: "Show details for review" }));
    fireEvent.click(project.getByRole("button", { name: "View review" }));
    const preview = await screen.findByRole("dialog", { name: "review" });
    expect(within(preview).getByText("Other project copy")).toBeVisible();
    fireEvent.keyDown(preview, { key: "Escape" });
    await waitFor(() => expect(preview).not.toBeInTheDocument());

    const user = within(screen.getByRole("region", { name: "User Skills" }));
    fireEvent.click(user.getByRole("button", { name: "Show details for review" }));
    fireEvent.click(user.getByRole("button", { name: "Delete review" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/settings/skills/user-review?scope=user", expect.objectContaining({ method: "DELETE" }));
  });

  it("offers Add skill in global and workspace Settings", async () => {
    renderTab(null);
    await screen.findByText("alpha");
    expect(screen.getByRole("button", { name: "Add skill" })).toBeInTheDocument();
    cleanup();
    renderTab("/tmp/ws");
    expect(await screen.findByRole("button", { name: "Add skill" })).toBeInTheDocument();
  });

  it("creates a project skill from the Add skill menu", async () => {
    renderTab("/tmp/ws");
    const add = await screen.findByRole("button", { name: "Add skill" });
    fireEvent.pointerDown(add);
    fireEvent.click(add);
    const write = await screen.findByText("Write from scratch");
    fireEvent.click(write);
    fireEvent.change(await screen.findByLabelText("Installation scope"), { target: { value: "project" } });
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "new-skill" } });
    const description = screen.getByLabelText("Description");
    fireEvent.change(description, { target: { value: "New project skill" } });
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => {
      expect(calls.some((call) => call.method === "POST" && call.url.startsWith("/api/settings/skills?cwd=") && (call.body as { name?: string } | undefined)?.name === "new-skill")).toBe(true);
    });
  });

  it("deletes a project skill after confirmation", async () => {
    renderTab("/tmp/ws");
    await screen.findByText("beta");
    fireEvent.click(screen.getByRole("button", { name: "Show details for beta" }));
    const deleteButton = screen.getByRole("button", { name: "Delete beta" });
    fireEvent.click(deleteButton);
    const confirm = await screen.findByRole("button", { name: "Delete" });
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(calls.some((call) => call.method === "DELETE" && call.url.includes("/api/settings/skills/project-1"))).toBe(true);
    });
  });

  it("refetches the composer catalogue once a skill is disabled", async () => {
    renderTab("/tmp/ws");
    await screen.findByText("beta");
    const catalogueReads = () => calls.filter((call) => call.url.startsWith("/api/composer/commands?")).length;
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    const { unmount } = renderHook(() => useQuery(slashCommandsQuery("/tmp/ws")), { wrapper });
    await waitFor(() => expect(catalogueReads()).toBe(1));

    fireEvent.click(screen.getByRole("switch", { name: "Enable beta" }));

    await waitFor(() => expect(catalogueReads()).toBeGreaterThan(1));
    expect(calls.some((call) => call.method === "PUT" && call.url.startsWith("/api/settings/skills/toggle"))).toBe(true);
    unmount();
  });

  it("keeps the saved policy visible while a live refresh is pending", async () => {
    let enabled = true;
    let pending = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/skills/toggle")) {
        enabled = false;
        pending = true;
        return jsonResponse({ ok: true, configured: true, runtime_refresh_pending: true });
      }
      if (url === "/api/settings/skills/refresh") {
        pending = false;
        return jsonResponse({ ok: true, configured: true });
      }
      const response = await defaultFetch(url, init);
      if (url.startsWith("/api/settings/skills?cwd=")) {
        const data = await response.json();
        data.skills[0].enabled = enabled;
        return jsonResponse({ ...data, configured: !enabled, runtime_refresh_pending: pending });
      }
      return response;
    });
    try {
      renderTab("/tmp/ws");
      const toggle = await screen.findByRole("switch", { name: "Enable alpha" });
      fireEvent.click(toggle);
      const retry = await screen.findByRole("button", { name: i18n.t("skills.retryRefresh") });
      expect(toggle).not.toBeChecked();
      expect(screen.getByText(i18n.t("skills.refreshPending"))).toBeInTheDocument();
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByText(i18n.t("skills.refreshPending"))).not.toBeInTheDocument());
    } finally {
      fetchMock.mockImplementation(async (input, init = {}) => defaultFetch(String(input), init));
    }
  });

  it("restores the retry action when Settings reopen after a file refresh failure", async () => {
    let pending = true;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === "/api/settings/skills/refresh") {
        pending = false;
        return jsonResponse({ ok: true });
      }
      const response = await defaultFetch(url, init);
      if ((init.method ?? "GET") === "GET" && url.startsWith("/api/settings/skills?cwd=")) {
        return jsonResponse({ ...await response.json(), runtime_refresh_pending: pending });
      }
      return response;
    });
    try {
      const first = renderTab("/tmp/ws");
      await screen.findByText(i18n.t("skills.refreshPending"));
      first.unmount();

      renderTab("/tmp/ws");
      const retry = await screen.findByRole("button", { name: i18n.t("skills.retryRefresh") });
      expect(screen.getByText(i18n.t("skills.refreshPending"))).toBeInTheDocument();
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByText(i18n.t("skills.refreshPending"))).not.toBeInTheDocument());
    } finally {
      fetchMock.mockImplementation(async (input, init = {}) => defaultFetch(String(input), init));
    }
  });

  it("refetches every workspace catalogue when the global policy changes", async () => {
    renderTab("/tmp/ws");
    await screen.findByText("beta");
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    const readsFor = (cwd: string) => calls.filter((call) => call.url.startsWith("/api/composer/commands?") && call.url.includes(`cwd=${encodeURIComponent(cwd)}`)).length;
    const other = renderHook(() => useQuery(slashCommandsQuery("/tmp/other")), { wrapper });
    await waitFor(() => expect(readsFor("/tmp/other")).toBe(1));

    fireEvent.click(screen.getByRole("switch", { name: "Enable beta" }));

    await waitFor(() => expect(readsFor("/tmp/other")).toBeGreaterThan(1));
    other.unmount();
  });

  it("refetches the catalogue when the tab has no workspace scope", async () => {
    renderTab(null);
    await screen.findByText("beta");
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    const catalogueReads = () => calls.filter((call) => call.url.startsWith("/api/composer/commands?")).length;
    const catalogue = renderHook(() => useQuery(slashCommandsQuery("/tmp/ws")), { wrapper });
    await waitFor(() => expect(catalogueReads()).toBe(1));

    fireEvent.click(screen.getByRole("switch", { name: "Enable beta" }));

    await waitFor(() => expect(catalogueReads()).toBeGreaterThan(1));
    catalogue.unmount();
  });

  it("opens the editor for a project skill", async () => {
    renderTab("/tmp/ws");
    await screen.findByText("beta");
    fireEvent.click(screen.getByRole("button", { name: "Show details for beta" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit beta" }));
    expect(await screen.findByRole("dialog", { name: "Edit skill" })).toBeInTheDocument();
  });

  it("offers a button to open a new conversation from the chat dialog", async () => {
    renderTab("/tmp/ws");
    const add = await screen.findByRole("button", { name: "Add skill" });
    fireEvent.pointerDown(add);
    fireEvent.click(add);
    fireEvent.click(await screen.findByText("Chat with Claude"));
    expect(await screen.findByRole("button", { name: "Open new conversation" })).toBeInTheDocument();
  });

  it("imports an uploaded skill from the upload dialog", async () => {
    renderTab("/tmp/ws");
    const add = await screen.findByRole("button", { name: "Add skill" });
    fireEvent.pointerDown(add);
    fireEvent.click(add);
    fireEvent.click(await screen.findByText("Upload a skill"));
    fireEvent.change(await screen.findByLabelText("Installation scope"), { target: { value: "project" } });
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!fileInput) throw new Error("file input not found");
    const file = new File(["---\nname: uploaded-skill\ndescription: Uploaded skill\n---\n"], "skill.md", { type: "text/markdown" });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByText("uploaded-skill")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => {
      expect(calls.some((call) => call.method === "POST" && call.url.includes("/api/settings/skills/upload/import?cwd="))).toBe(true);
    });
  });

  it("imports skills from the GitHub dialog", async () => {
    renderTab("/tmp/ws");
    const add = await screen.findByRole("button", { name: "Add skill" });
    fireEvent.pointerDown(add);
    fireEvent.click(add);
    fireEvent.click(await screen.findByText("Import from GitHub"));
    fireEvent.change(await screen.findByLabelText("Installation scope"), { target: { value: "project" } });
    const repoInput = await screen.findByLabelText("GitHub repository");
    fireEvent.change(repoInput, { target: { value: "owner/repo" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect((await screen.findAllByText("github-skill")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("checkbox", { name: /github-skill/ }));
    fireEvent.click(screen.getByRole("button", { name: "Import from GitHub" }));
    await waitFor(() => {
      expect(calls.some((call) => call.method === "POST" && call.url.includes("/api/settings/skills/import-github/import?cwd="))).toBe(true);
    });
  });
});
