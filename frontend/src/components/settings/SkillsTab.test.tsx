import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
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
  fetchMock.mockClear();
  calls.length = 0;
  vi.stubGlobal("fetch", fetchMock);
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SkillsTab", () => {
  it("lists Built-in, User and Project skills in distinct groups", async () => {
    renderTab("/tmp/ws");
    expect(await screen.findByText("alpha")).toBeInTheDocument();
    expect(await screen.findByText("beta")).toBeInTheDocument();
    const tables = screen.getAllByRole("table");
    expect(tables).toHaveLength(3);
    expect(within(tables[0]).getByText("alpha")).toBeInTheDocument();
    expect(within(tables[2]).getByText("beta")).toBeInTheDocument();
    expect(within(tables[0]).getByRole("button", { name: "View alpha" })).toBeInTheDocument();
    expect(within(tables[0]).queryByRole("button", { name: "Delete alpha" })).not.toBeInTheDocument();
    expect(within(tables[2]).getByRole("button", { name: "Delete beta" })).toBeInTheDocument();
    expect(within(tables[2]).getByText("/tmp/ws")).toBeInTheDocument();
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
    expect(builtin.getByRole("button", { name: "View review" })).toBeInTheDocument();
    expect(builtin.queryByRole("button", { name: "Delete review" })).toBeNull();
    expect(user.getByRole("button", { name: "Delete review" })).toBeInTheDocument();
    expect(builtin.getByText(i18n.t("skills.shadowed"))).toBeInTheDocument();
    expect(project.getByText("/local")).toBeInTheDocument();
    expect(project.getByText("/other")).toBeInTheDocument();
    expect(project.getAllByText("Effective")).toHaveLength(2);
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

    fireEvent.click(screen.getByRole("checkbox", { name: "Enable beta" }));

    await waitFor(() => expect(catalogueReads()).toBeGreaterThan(1));
    expect(calls.some((call) => call.method === "PUT" && call.url.startsWith("/api/settings/skills/toggle"))).toBe(true);
    unmount();
  });

  it("keeps the saved policy visible while a live refresh is pending", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/skills/toggle")) {
        return jsonResponse({ ok: true, configured: true, runtime_refresh_pending: true });
      }
      if (url === "/api/settings/skills/refresh") return jsonResponse({ ok: true, configured: true });
      return defaultFetch(url, init);
    });
    try {
      renderTab("/tmp/ws");
      const checkbox = await screen.findByRole("checkbox", { name: "Enable alpha" });
      fireEvent.click(checkbox);
      const retry = await screen.findByRole("button", { name: i18n.t("skills.retryRefresh") });
      expect(checkbox).not.toBeChecked();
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

    fireEvent.click(screen.getByRole("checkbox", { name: "Enable beta" }));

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

    fireEvent.click(screen.getByRole("checkbox", { name: "Enable beta" }));

    await waitFor(() => expect(catalogueReads()).toBeGreaterThan(1));
    catalogue.unmount();
  });

  it("opens the editor for a project skill", async () => {
    renderTab("/tmp/ws");
    await screen.findByText("beta");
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
