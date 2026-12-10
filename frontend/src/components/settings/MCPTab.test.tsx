import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router-dom";
import { FeedbackProvider } from "../feedback/FeedbackProvider";
import { useGuardedNavigation } from "../../app/layout/useGuardedNavigation";
import { queryClient } from "../../lib/client/query-client";
import i18n from "../../i18n";
import { mcpConnectorsKey } from "../../lib/settings";
import { MCPTab } from "./MCPTab";
import { SettingsDraftProvider } from "./settings-draft";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const defaultFetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  const method = (init.method || "GET").toUpperCase();
  if (url === "/api/mcp/connectors" && method === "GET") {
    return jsonResponse({
      connectors: [{
        connector_id: "mcp-paper-search",
        name: "paper-search",
        display_name: "Paper Search",
        description: "Search scientific literature",
        source: "custom", transport: "stdio", endpoint_url: null, command: "node", args: ["server.js"], socket_path: null,
        runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false },
        credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
        settings: { connector_id: "mcp-paper-search", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 },
        config_state: "valid", auth_state: "not-required", runtime_state: "ready", tool_count: 2, error: null,
      }],
    });
  }
  if (url === "/api/mcp/connectors/mcp-paper-search/settings" && method === "PUT") {
    return jsonResponse({ ok: true });
  }
  if (url === "/api/mcp/connectors/mcp-paper-search/tools" && method === "GET") return jsonResponse({ tools: [], cached_at: null });
  if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ capability: "optional", credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
  if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "PUT") return jsonResponse({ capability: "optional", credential_ref: "mcp-paper-search", configured: true, backend: "managed", delivery: "environment", target_name: "NCBI_API_KEY", environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
  return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
};
const fetchMock = vi.fn(defaultFetch);

async function mockConnectorSources() {
  const response = await defaultFetch("/api/mcp/connectors");
  const [base] = (await response.json()).connectors;
  const examples = [
    ["tool-10", "Tool 10", "builtin", true, "unknown"],
    ["2d", "2D", "builtin", false, "disabled"],
    ["tool-2", "Tool 2", "builtin", true, "error"],
    ["lit", "文献检索", "imported", true, "ready"],
    ["code", "代码分析", "custom", true, "unknown"],
    ["alpha", "Alpha", "custom", false, "disabled"],
  ] as const;
  const connectors = examples.map(([id, display_name, source, enabled, runtime_state]) => ({
    ...base, connector_id: id, name: id, display_name, source, settings: { ...base.settings, enabled }, runtime_state,
  }));
  fetchMock.mockImplementation(async (input, init) => String(input) === "/api/mcp/connectors"
    ? jsonResponse({ connectors })
    : defaultFetch(input, init));
}

function renderTab(cwd: string | null) {
  return render(
    <QueryClientProvider client={queryClient}>
      <SettingsDraftProvider><MCPTab workspaceCwd={cwd} /></SettingsDraftProvider>
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
  fetchMock.mockReset();
  fetchMock.mockImplementation(defaultFetch);
  vi.stubGlobal("fetch", fetchMock);
  queryClient.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCPTab", () => {
  it("offers the same global connector controls when no workspace is active", async () => {
    renderTab(null);
    expect(await screen.findByText("Paper Search")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Enable Paper Search" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Test connection" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show details for Paper Search" }));
    expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add connector" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryAllByText("Loading…")).toHaveLength(0));
  });

  it("groups connectors by source and sorts each group by enabled state and display name", async () => {
    await mockConnectorSources();
    renderTab("/tmp/ws");

    const builtin = await screen.findByRole("region", { name: "Built-in MCP Servers" });
    const user = screen.getByRole("region", { name: "User MCP Servers" });
    const names = (region: HTMLElement) => within(region).getAllByRole("switch").map((item) => item.closest("li")?.querySelector("button span span")?.textContent);
    expect(names(builtin)).toEqual(["Tool 2", "Tool 10", "2D"]);
    expect(names(user)).toEqual(["代码分析", "文献检索", "Alpha"]);
    expect(within(builtin).getByText("Connection failed")).toBeVisible();
    expect(within(user).queryByText("Ready")).not.toBeInTheDocument();

    await act(() => i18n.changeLanguage("zh-Hans"));
    expect(names(builtin)).toEqual(["Tool 2", "Tool 10", "2D"]);
    expect(names(user)).toEqual(["代码分析", "文献检索", "Alpha"]);
  });

  it.each([
    { filter: "Enabled", builtin: ["Tool 2", "Tool 10"], user: ["代码分析", "文献检索"] },
    { filter: "Connected / Ready", builtin: [], user: ["文献检索"] },
    { filter: "Imported", builtin: [], user: ["文献检索"] },
  ])("filters by $filter before displaying nonempty source groups", async ({ filter, builtin, user }) => {
    await mockConnectorSources();
    renderTab(null);
    await screen.findByRole("region", { name: "User MCP Servers" });
    await pickMenu("Filter connectors", filter);
    const names = (label: string) => {
      const region = screen.queryByRole("region", { name: label });
      return region ? within(region).getAllByRole("switch").map((item) => item.closest("li")?.querySelector("button span span")?.textContent) : [];
    };
    expect(names("Built-in MCP Servers")).toEqual(builtin);
    expect(names("User MCP Servers")).toEqual(user);
  });

  it("expands connector details directly below its row and collapses in place", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "GET") return jsonResponse({
        connectors: [{
          connector_id: "mcp-paper-search", name: "paper-search", display_name: "Paper Search", description: "Search scientific literature",
          source: "builtin", transport: "stdio", endpoint_url: null, command: "node", args: ["server.js"], socket_path: null,
          runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false },
          credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
          settings: { connector_id: "mcp-paper-search", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 },
          config_state: "valid", auth_state: "not-required", runtime_state: "ready", tool_count: 1, error: null,
        }],
      });
      if (url === "/api/mcp/connectors/mcp-paper-search/tools?cwd=%2Ftmp%2Fws" && method === "GET") return jsonResponse({ tools: [{ name: "search_pubmed", title: "Search PubMed", description: "Search papers", read_only: true, decision: "ask", decision_scope: "global" }], cached_at: 1 });
      if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ capability: "optional", credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
      return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
    });
    renderTab("/tmp/ws");

    const toggle = await screen.findByRole("button", { name: "Show details for Paper Search" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    const permissions = screen.getByText("Tool use permissions").closest("details")!;
    const advanced = screen.getByText("Advanced settings").closest("details")!;
    expect(permissions).not.toHaveAttribute("open");
    expect(advanced).not.toHaveAttribute("open");
    expect(screen.getByText("Ready", { selector: "p" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();

    await userEvent.click(permissions.querySelector("summary")!);
    const permission = await screen.findByRole("button", { name: /^Permission for search_pubmed:/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle.closest("li")).toBe(permission.closest("ul")?.closest("li"));
    expect(advanced).not.toHaveAttribute("open");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/probe"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Hide details for Paper Search" }));
    expect(screen.queryByLabelText(/^Permission for search_pubmed:/)).not.toBeInTheDocument();
  });

  it("toggles a server with the enabled switch", async () => {
    renderTab("/tmp/ws");

    const toggle = await screen.findByRole("switch", { name: "Enable Paper Search" });
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/mcp/connectors/mcp-paper-search/settings",
        expect.objectContaining({ method: "PUT", body: expect.stringContaining('"enabled":false') }),
      );
    });
  });

  it("records the result of an explicit connection test and shows its diagnostics in Advanced settings", async () => {
    const user = userEvent.setup();
    const probeUrl = "/api/mcp/connectors/mcp-paper-search/probe";
    fetchMock.mockImplementation((input, init) => String(input) === probeUrl
      ? Promise.resolve(jsonResponse({ runtime_state: "error", auth_state: "not-required", error: "Connection timed out", checked_at: 1000 }))
      : defaultFetch(input, init));
    renderTab(null);

    await user.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    expect(fetchMock).not.toHaveBeenCalledWith(probeUrl, expect.anything());
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Last connection test failed")).toHaveAttribute("role", "status");
    expect(fetchMock).toHaveBeenCalledWith(probeUrl, expect.objectContaining({ method: "POST" }));
    expect(screen.getByText("Connection timed out", { selector: "dd" })).not.toBeVisible();

    await user.click(screen.getByText("Advanced settings"));
    expect(screen.getByText("Last connection test")).toBeVisible();
    expect(screen.getByText("Connection timed out", { selector: "dd" })).toBeVisible();
  });

  it.each(["newer tool discovery", "re-enable", "credential update"] as const)(
    "keeps the latest server state after a failed test and retires the old result on %s",
    async (change) => {
      const user = userEvent.setup();
      const [base] = (await (await defaultFetch("/api/mcp/connectors")).json()).connectors;
      let connector = { ...base, runtime_state: "unknown" };
      let cachedAt: number | null = null;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/mcp/connectors") return jsonResponse({ connectors: [connector] });
        if (url.endsWith("/probe")) return jsonResponse({
          runtime_state: "error", auth_state: "needs-auth", error: "Authorization failed", checked_at: 1000,
        });
        if (url.endsWith("/tools")) return jsonResponse({ tools: [], cached_at: cachedAt });
        if (url.endsWith("/settings") && init?.method === "PUT") {
          const { enabled } = JSON.parse(String(init.body));
          connector = {
            ...connector, runtime_state: enabled ? "ready" : "disabled",
            settings: { ...connector.settings, enabled, revision: connector.settings.revision + 1 },
          };
          return jsonResponse(connector);
        }
        if (url.endsWith("/credential") && init?.method === "PUT") {
          connector = { ...connector, revision: connector.revision + 1, auth_state: "configured", runtime_state: "ready" };
        }
        return defaultFetch(input, init);
      });

      renderTab(null);
      await user.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
      const test = screen.getByRole("button", { name: "Test connection" });
      await user.click(test);
      expect(await screen.findByText("Last connection test failed")).toBeVisible();
      expect(screen.getByText("Starts on demand", { selector: "p" })).toBeVisible();
      expect(screen.queryByText("Authentication needed")).not.toBeInTheDocument();
      await waitFor(() => expect(test).toBeEnabled());

      if (change === "re-enable") {
        const toggle = screen.getByRole("switch", { name: "Enable Paper Search" });
        await user.click(toggle);
        await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled"));
        expect(screen.queryByText("Last connection test failed")).not.toBeInTheDocument();
        await user.click(toggle);
      } else if (change === "credential update") {
        await user.click(screen.getByText("Optional access credential"));
        await user.type(screen.getByLabelText("API key or token"), "replacement");
        await user.click(screen.getByRole("button", { name: "Save authentication" }));
      } else {
        connector = { ...connector, runtime_state: "ready" };
        cachedAt = 2000;
        await act(() => queryClient.invalidateQueries({ queryKey: mcpConnectorsKey }));
      }

      expect(await screen.findByText("Ready", { selector: "p" })).toBeVisible();
      await waitFor(() => expect(screen.queryByText("Last connection test failed")).not.toBeInTheDocument());
      await waitFor(() => expect(test).toBeEnabled());
      await pickMenu("Filter connectors", "Connected / Ready");
      expect(screen.getByRole("switch", { name: "Enable Paper Search" })).toBeChecked();
    },
  );

  it("moves an expanded connector immediately and rolls back the same row and focus on failure", async () => {
    const user = userEvent.setup();
    const [base] = (await (await defaultFetch("/api/mcp/connectors")).json()).connectors;
    const second = { ...base, connector_id: "second", name: "second", display_name: "Second", description: "" };
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/mcp/connectors") return jsonResponse({ connectors: [second, base] });
      if (String(input).endsWith("/settings") && init?.method === "PUT") return pending;
      return defaultFetch(input, init);
    });
    renderTab(null);
    const group = await screen.findByRole("region", { name: "User MCP Servers" });
    const order = () => within(group).getAllByRole("switch").map((item) => item.getAttribute("id"));
    const initial = order();
    await user.click(within(group).getByRole("button", { name: "Show details for Paper Search" }));
    await user.click(within(group).getByText("Advanced settings"));

    const toggle = within(group).getByRole("switch", { name: "Enable Paper Search" });
    toggle.focus();
    await user.keyboard(" ");
    await waitFor(() => expect(order()).toEqual([...initial].reverse()));
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveFocus();
    expect(within(toggle.closest("li")!).getByText("Advanced settings").closest("details")).toHaveAttribute("open");

    await act(async () => finish(jsonResponse({ error: "Settings conflict" }, 409)));
    expect(await screen.findByText("Settings conflict")).toHaveAttribute("role", "alert");
    expect(order()).toEqual(initial);
    expect(toggle).toBeChecked();
    expect(toggle).toHaveFocus();
    expect(within(group).getByRole("button", { name: "Hide details for Paper Search" })).toHaveAttribute("aria-expanded", "true");
  });

  it.each(["bearer", "oauth"] as const)("shows authentication guidance for %s and preserves a configured header binding", async (auth) => {
    const user = userEvent.setup();
    const [base] = (await (await defaultFetch("/api/mcp/connectors")).json()).connectors;
    const connector = {
      ...base, transport: "streamable_http", endpoint_url: "https://example.com/mcp", command: null, args: [],
      runtime_config: { ...base.runtime_config, auth, terms_url: "https://example.com/terms" },
      auth_state: "needs-auth", runtime_state: "unknown",
    };
    const credential = {
      capability: "required", configured: true, credential_ref: "saved-ref", backend: "environment",
      delivery: "header", target_name: "X-Lab-Token", environment_variable: "LAB_TOKEN",
      suggested_delivery: "bearer", suggested_target_name: "Authorization",
    };
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/mcp/connectors") return jsonResponse({ connectors: [connector] });
      if (String(input).endsWith("/credential")) {
        return jsonResponse(init?.method === "DELETE"
          ? { ...credential, configured: false, credential_ref: null, backend: null, delivery: null, target_name: null, environment_variable: null }
          : credential);
      }
      return defaultFetch(input, init);
    });

    renderTab(null);
    await user.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    if (auth === "oauth") {
      expect(screen.getByText(/This server uses OAuth/)).toBeVisible();
      await user.click(await screen.findByText("Use a static access credential"));
    }
    expect(await screen.findByText(/Uses the environment variable LAB_TOKEN/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://example.com/terms");
    expect(screen.queryByLabelText("API key or token")).not.toBeInTheDocument();
    await user.click(screen.getByText("Advanced settings"));
    expect(screen.getByLabelText("Target name")).toHaveValue("X-Lab-Token");
    fireEvent.change(screen.getByLabelText("Source environment variable"), { target: { value: "NEW_LAB_TOKEN" } });
    expect(screen.getByText(/Uses the environment variable NEW_LAB_TOKEN/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save authentication" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/credential$/), expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ backend: "environment", delivery: "header", target_name: "X-Lab-Token", environment_variable: "NEW_LAB_TOKEN", revision: 1 }),
    })));
    const remove = screen.getByRole("button", { name: "Remove authentication" });
    await waitFor(() => expect(remove).toBeEnabled());
    await user.click(remove);
    await waitFor(() => expect(remove).not.toBeInTheDocument());
  });

  it("saves connector authentication without displaying the secret again", async () => {
    renderTab(null);
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    await userEvent.click(await screen.findByText("Optional access credential"));
    const secret = await screen.findByLabelText("API key or token");
    fireEvent.change(secret, { target: { value: "test-secret-value" } });
    fireEvent.click(screen.getByRole("button", { name: "Save authentication" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/mcp/connectors/mcp-paper-search/credential",
      expect.objectContaining({ method: "PUT", body: expect.stringContaining('"secret":"test-secret-value"') }),
    ));
    await waitFor(() => expect(secret).toHaveValue(""));
    expect(screen.queryByDisplayValue("test-secret-value")).not.toBeInTheDocument();
  });

  it("locks connector actions and credential inputs until a credential save completes", async () => {
    const user = userEvent.setup();
    let finishSaving!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finishSaving = resolve; });
    const url = "/api/mcp/connectors/mcp-paper-search/credential";
    fetchMock.mockImplementation((input, init = {}) =>
      String(input) === url && init.method === "PUT" ? pending : defaultFetch(input, init),
    );
    renderTab(null);
    await user.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    await userEvent.click(await screen.findByText("Optional access credential"));
    const secret = await screen.findByLabelText("API key or token");
    await user.type(secret, "first");
    await user.click(screen.getByText("Advanced settings"));
    const backend = screen.getByRole("button", { name: /^Credential source:/ });
    const save = screen.getByRole("button", { name: "Save authentication" });
    await user.click(save);

    const toggle = screen.getByRole("switch", { name: "Enable Paper Search" });
    const editButton = screen.getByRole("button", { name: "Edit" });
    for (const field of [save, secret, backend, editButton, screen.getByRole("button", { name: "Add connector" })]) {
      expect(field).toBeDisabled();
    }
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    await user.click(toggle);
    await user.click(editButton);
    await user.type(secret, " ignored");
    expect(secret).toHaveValue("first");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);

    finishSaving(await defaultFetch(url, { method: "PUT" }));
    await waitFor(() => expect(secret).toBeEnabled());
    expect(secret).toHaveValue("");
    await user.type(secret, "next");
    expect(secret).toHaveValue("next");
  });

  it("shows a single empty state when no server is configured", async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ connectors: [] }));
    renderTab("/tmp/ws");

    expect(await screen.findByText("No MCP servers configured.")).toBeVisible();
    expect(screen.queryByRole("region", { name: "User MCP Servers" })).not.toBeInTheDocument();
  });

  it("shows the connector creation form", async () => {
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.getByLabelText("Endpoint URL")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create and enable" })).toBeDisabled();
  });

  async function pickMenu(label: string, option: string) {
    const trigger = screen.getByRole("button", { name: new RegExp(`^${label}:`) });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
  }
  it("clears transport-specific values when transport changes", async () => {
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://example.com/mcp" } });
    await pickMenu("Transport", "Local process");
    expect(screen.getByLabelText("Command")).toHaveValue("");
  });

  it("rejects malformed remote URLs before submission", async () => {
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Remote" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "remote" } });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "not-a-url" } });
    expect(screen.getByRole("button", { name: "Create and enable" })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/mcp/connectors", expect.objectContaining({ method: "POST" }));
  });

  it("searches and filters connectors", async () => {
    renderTab("/tmp/ws");
    await screen.findByText("Paper Search");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search connectors" }), { target: { value: "missing" } });
    expect(screen.getByText("No connectors match the current search and filter.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search connectors" }), { target: { value: "" } });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search connectors" }), { target: { value: "scientific literature" } });
    expect(screen.getByText("Paper Search")).toBeVisible();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search connectors" }), { target: { value: "paper-search" } });
    expect(screen.getByText("Paper Search")).toBeVisible();
    await pickMenu("Filter connectors", "Remote");
    expect(screen.getByText("No connectors match the current search and filter.")).toBeInTheDocument();
  });

  it("refreshes the connector status after the post-create probe completes", async () => {
    let connector: Record<string, unknown> | undefined;
    let finishProbe!: () => void;
    const pendingProbe = new Promise<void>((resolve) => { finishProbe = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "POST") {
        connector = {
        connector_id: "mcp-new", name: "new", display_name: "New", description: "", source: "custom", transport: "streamable_http", endpoint_url: "https://example.com/mcp", command: null, args: [], socket_path: null,
        runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "auto", allow_private: false }, credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
        settings: { connector_id: "mcp-new", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 }, config_state: "valid", auth_state: "not-required", runtime_state: "unknown", tool_count: 0, error: null,
        };
        return jsonResponse(connector, 201);
      }
      if (url === "/api/mcp/connectors" && method === "GET" && connector) return jsonResponse({ connectors: [connector] });
      if (url === "/api/mcp/connectors/mcp-new/probe" && method === "POST") {
        await pendingProbe;
        connector = { ...connector, runtime_state: "ready", tool_count: 3 };
        return jsonResponse({ runtime_state: "ready", auth_state: "not-required", error: null, tools: [] });
      }
      return defaultFetch(input, init);
    });
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and enable" }));
    expect(await screen.findByRole("switch", { name: "Enable New" })).toBeChecked();
    expect(screen.queryByRole("heading", { name: "Add connector" })).not.toBeInTheDocument();
    finishProbe();
    const disclosure = await screen.findByRole("button", { name: "Show details for New" });
    await waitFor(() => expect(disclosure).toBeEnabled());
    fireEvent.click(disclosure);
    expect(await screen.findByText(/3 tools/)).toBeVisible();
  });

  it("opens an editable form for custom connectors", async () => {
    renderTab(null);
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByRole("heading", { name: "Edit connector" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("Paper Search");
    expect(screen.getByLabelText("Command")).toHaveValue("node");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
  });

  it.each([false, true])("preserves advanced settings when editing a connector (change endpoint: %s)", async (changeEndpoint) => {
    const [base] = (await (await defaultFetch("/api/mcp/connectors")).json()).connectors;
    const connector = {
      ...base, transport: "streamable_http", endpoint_url: "https://example.com/mcp", command: null, args: [],
      runtime_config: {
        ...base.runtime_config, lifecycle: "keep-alive", request_timeout_ms: 25000, idle_timeout_minutes: 0,
        headers: { "X-Token": { kind: "literal", value: "" } }, auth: "oauth", oauth_client_id: "lab", oauth_scope: "read",
      },
    };
    const url = "/api/mcp/connectors/mcp-paper-search";
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/mcp/connectors") return jsonResponse({ connectors: [connector] });
      if (String(input) === url && init?.method === "PATCH") return jsonResponse({ ...connector, revision: 2 });
      if (String(input) === `${url}/probe`) return jsonResponse({ checked_at: 1000, error: null });
      return defaultFetch(input, init);
    });
    renderTab(null);
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const advanced = screen.getByRole("button", { name: "Advanced settings", expanded: false });
    expect(screen.queryByLabelText("OAuth client ID")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Endpoint URL")).toHaveValue("https://example.com/mcp");
    fireEvent.click(advanced);
    expect(screen.getByLabelText("OAuth client ID")).toHaveValue("lab");
    expect(screen.getByLabelText("Request timeout (ms)")).toHaveValue("25000");
    fireEvent.click(advanced);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Research Search" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Updated description" } });
    if (changeEndpoint) {
      fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://example.com/v2/mcp" } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({
        revision: 1, display_name: "Research Search", description: "Updated description",
        ...(changeEndpoint ? { endpoint_url: "https://example.com/v2/mcp" } : {}),
      }),
    })));
  });

  it("saves another advanced setting when the idle timeout is zero", async () => {
    const [base] = (await (await defaultFetch("/api/mcp/connectors")).json()).connectors;
    const connector = {
      ...base,
      runtime_config: { ...base.runtime_config, lifecycle: "keep-alive", request_timeout_ms: 25000, idle_timeout_minutes: 0 },
    };
    const url = "/api/mcp/connectors/mcp-paper-search";
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === "/api/mcp/connectors") return jsonResponse({ connectors: [connector] });
      if (String(input) === url && init?.method === "PATCH") return jsonResponse({ ...connector, revision: 2 });
      if (String(input) === `${url}/probe`) return jsonResponse({ checked_at: 1000, error: null });
      return defaultFetch(input, init);
    });

    renderTab(null);
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced settings", expanded: false }));
    expect(screen.getByLabelText("Idle timeout (minutes)")).toHaveValue("0");
    const requestTimeout = screen.getByLabelText("Request timeout (ms)");
    const save = screen.getByRole("button", { name: "Save changes" });

    for (const invalid of ["0", "1.5"]) {
      fireEvent.change(requestTimeout, { target: { value: invalid } });
      fireEvent.click(save);
      expect(screen.getByText(/Request timeout must be a positive/)).toBeVisible();
      expect(fetchMock).not.toHaveBeenCalledWith(url, expect.objectContaining({ method: "PATCH" }));
    }

    fireEvent.change(requestTimeout, { target: { value: "30000" } });
    fireEvent.click(save);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
      method: "PATCH",
      body: expect.stringContaining('"idle_timeout_minutes":0'),
    })));
    const [, request] = fetchMock.mock.calls.find(([input, init]) => input === url && init?.method === "PATCH")!;
    expect(JSON.parse(String(request?.body)).runtime_config).toMatchObject({
      lifecycle: "keep-alive", request_timeout_ms: 30000, idle_timeout_minutes: 0,
    });
  });

  it("preserves quoted and escaped local command arguments", async () => {
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Local" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "local" } });
    await pickMenu("Transport", "Local process");
    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "node" } });
    fireEvent.change(screen.getByLabelText("Arguments"), { target: { value: '--config "/Users/me/My Project/config.json" --label escaped\\ value ""' } });
    fireEvent.click(screen.getByRole("button", { name: "Create and enable" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/mcp/connectors", expect.objectContaining({ method: "POST" })));
    const request = fetchMock.mock.calls.find(([url, init]) => url === "/api/mcp/connectors" && (init as RequestInit)?.method === "POST")![1] as RequestInit;
    expect(JSON.parse(String(request.body)).args).toEqual(["--config", "/Users/me/My Project/config.json", "--label", "escaped value", ""]);
  });

  it("shows credential request failures instead of an endless loading state", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ error: "Credential service unavailable" }, 503);
      return defaultFetch(input, init);
    });
    renderTab(null);
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    expect(await screen.findByText("Credential service unavailable")).toHaveAttribute("role", "alert");
    await waitFor(() => expect(screen.queryAllByText("Loading…")).toHaveLength(0));
  });

  it("does not offer an API key for built-in connectors that cannot consume one", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "GET") return jsonResponse({ connectors: [{
        connector_id: "mcp_builtin_clinical_trials", name: "clinical-trials", display_name: "Clinical Trials", description: "Search public trials",
        source: "builtin", transport: "stdio", endpoint_url: null, command: "node", args: ["server.js", "clinical_trials"], socket_path: null,
        runtime_config: { lifecycle: "lazy", expose_resources: false, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false },
        credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
        settings: { connector_id: "mcp_builtin_clinical_trials", enabled: false, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 },
        config_state: "valid", auth_state: "not-required", runtime_state: "disabled", tool_count: 4, error: null,
      }] });
      if (url === "/api/mcp/connectors/mcp_builtin_clinical_trials/tools" && method === "GET") return jsonResponse({ tools: [], cached_at: null });
      if (url === "/api/mcp/connectors/mcp_builtin_clinical_trials/credential" && method === "GET") return jsonResponse({ capability: "unsupported", credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: null, suggested_target_name: null });
      return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
    });
    renderTab(null);

    fireEvent.click(await screen.findByRole("button", { name: "Show details for Clinical Trials" }));

    await waitFor(() => expect(screen.queryAllByText("Loading…")).toHaveLength(0));
    expect(screen.queryByText("Optional API key")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("API key or token")).not.toBeInTheDocument();
    expect(screen.getByText("MCP connection: no authentication")).not.toBeVisible();
  });

  it("renders the MCP management controls in Simplified Chinese", async () => {
    await i18n.changeLanguage("zh-Hans");
    renderTab("/tmp/ws");

    expect(await screen.findByRole("button", { name: "添加连接器" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "用户 MCP 服务器" })).toBeVisible();
    fireEvent.click(screen.getByRole("switch", { name: "启用 Paper Search" }).closest("li")!.querySelector("button")!);
    expect(screen.getByRole("button", { name: "测试连接" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用 Paper Search" })).toBeChecked();
    expect(screen.getByText("就绪", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByText(/2 个工具/)).toBeInTheDocument();
  });

  it("refuses to open another connector form while a save is in flight", async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "POST") {
        await createGate;
        return jsonResponse({
          connector_id: "mcp-new", name: "new", display_name: "New", description: "", source: "custom", transport: "streamable_http", endpoint_url: "https://example.com/mcp", command: null, args: [], socket_path: null,
          runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "auto", allow_private: false }, credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
          settings: { connector_id: "mcp-new", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 }, config_state: "valid", auth_state: "not-required", runtime_state: "unknown", tool_count: 0, error: null,
        }, 201);
      }
      if (url === "/api/mcp/connectors/mcp-new/probe" && method === "POST") return jsonResponse({ runtime_state: "ready", auth_state: "not-required", error: null, tools: [] });
      return defaultFetch(input, init);
    });
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and enable" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/mcp/connectors", expect.objectContaining({ method: "POST" })));

    expect(screen.getByRole("button", { name: "Hide details for Paper Search" })).toBeDisabled();
    const edit = await screen.findByRole("button", { name: "Edit" });
    expect(edit).toBeDisabled();
    fireEvent.click(edit);
    expect(screen.queryByRole("heading", { name: "Edit connector" })).not.toBeInTheDocument();

    releaseCreate();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Add connector" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("heading", { name: "Edit connector" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("Paper Search");
  });
  it("moves the built-in launch command and internal ID into Advanced settings", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "GET") {
        return jsonResponse({
          connectors: [{
            connector_id: "mcp-paper-search",
            name: "paper-search",
            display_name: "Paper Search",
            description: "Search scientific literature",
            source: "builtin", transport: "stdio", endpoint_url: null, command: "/repo/apps/server/node_modules/.bin/tsx", args: ["/repo/apps/server/src/mcp/builtin/paper-search-server.ts"], socket_path: null,
            runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false },
            credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
            settings: { connector_id: "mcp-paper-search", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 },
            config_state: "valid", auth_state: "not-required", runtime_state: "ready", tool_count: 3, error: null,
          }],
        });
      }
      if (url === "/api/mcp/connectors/mcp-paper-search/tools" && method === "GET") {
        return jsonResponse({ tools: [], cached_at: null });
      }
      if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ capability: "optional", credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
      return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
    });
    renderTab("/tmp/ws");

    fireEvent.click(await screen.findByRole("button", { name: /Paper Search/ }));

    expect(await screen.findByText(/Search PubMed, arXiv, and Crossref/)).toBeVisible();
    expect(screen.getByText(/\.bin\/tsx/)).not.toBeVisible();
    await userEvent.click(screen.getByText("Advanced settings"));
    expect(screen.getByText(/\.bin\/tsx/)).toBeVisible();
  });

  it("closes the create form after a successful save even when the probe fails", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "POST") return jsonResponse({
        connector_id: "mcp-new", name: "new", display_name: "New", description: "", source: "custom", transport: "streamable_http", endpoint_url: "https://example.com/mcp", command: null, args: [], socket_path: null,
        runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "auto", allow_private: false }, credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
        settings: { connector_id: "mcp-new", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 }, config_state: "valid", auth_state: "not-required", runtime_state: "unknown", tool_count: 0, error: null,
      }, 201);
      if (url === "/api/mcp/connectors/mcp-new/probe" && method === "POST") return jsonResponse({ runtime_state: "error", auth_state: "not-required", error: "probe failed", tools: [] });
      return defaultFetch(input, init);
    });
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and enable" }));

    expect(await screen.findByText(/Connector was saved, but the connection test failed: probe failed/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Add connector" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add connector" })).toBeEnabled();
    const listCalls = fetchMock.mock.calls.filter(([url, init]) => url === "/api/mcp/connectors" && ((init as RequestInit)?.method || "GET") === "GET");
    expect(listCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("disables the other rows while a connector mutation is in flight", async () => {
    const second = {
      connector_id: "mcp-second", name: "second", display_name: "Second Server", description: "Another server", source: "custom", transport: "stdio", endpoint_url: null, command: "node", args: ["second.js"], socket_path: null,
      runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false }, credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
      settings: { connector_id: "mcp-second", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 }, config_state: "valid", auth_state: "not-required", runtime_state: "ready", tool_count: 0, error: null,
    };
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "GET") return jsonResponse({
        connectors: [{
          connector_id: "mcp-paper-search", name: "paper-search", display_name: "Paper Search", description: "Search scientific literature", source: "custom", transport: "stdio", endpoint_url: null, command: "node", args: ["server.js"], socket_path: null,
          runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false }, credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
          settings: { connector_id: "mcp-paper-search", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 }, config_state: "valid", auth_state: "not-required", runtime_state: "ready", tool_count: 2, error: null,
        }, second],
      });
      if (url === "/api/mcp/connectors/mcp-paper-search/settings" && method === "PUT") { await saveGate; return jsonResponse({ ok: true }); }
      return defaultFetch(input, init);
    });
    renderTab("/tmp/ws");

    const paperToggle = await screen.findByRole("switch", { name: "Enable Paper Search" });
    fireEvent.click(paperToggle);

    const secondToggle = screen.getByRole("switch", { name: "Enable Second Server" });
    await waitFor(() => expect(secondToggle).toHaveAttribute("aria-disabled", "true"));
    expect(within(secondToggle.closest("li")!).getByRole("button", { name: "Show details for Second Server" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add connector" })).toBeDisabled();

    releaseSave();
    await waitFor(() => expect(secondToggle).not.toHaveAttribute("aria-disabled"));
  });

  it("keeps the connector form read-only while the save is in flight", async () => {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); const method = (init.method || "GET").toUpperCase();
      if (url === "/api/mcp/connectors" && method === "POST") {
        await createGate;
        return jsonResponse({
          connector_id: "mcp-new", name: "new", display_name: "New", description: "", source: "custom", transport: "streamable_http", endpoint_url: "https://example.com/mcp", command: null, args: [], socket_path: null,
          runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "auto", allow_private: false }, credential_ref: null, revision: 1, created_at: 1, updated_at: 1,
          settings: { connector_id: "mcp-new", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 }, config_state: "valid", auth_state: "not-required", runtime_state: "unknown", tool_count: 0, error: null,
        }, 201);
      }
      if (url === "/api/mcp/connectors/mcp-new/probe" && method === "POST") return jsonResponse({ runtime_state: "ready", auth_state: "not-required", error: null, tools: [] });
      return defaultFetch(input, init);
    });
    renderTab("/tmp/ws");
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("Endpoint URL"), { target: { value: "https://example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and enable" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/mcp/connectors", expect.objectContaining({ method: "POST" })));
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.getByLabelText("ID")).toBeDisabled();
    expect(screen.getByLabelText("Endpoint URL")).toBeDisabled();
    expect(screen.getByLabelText("Description")).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Transport:/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Advanced settings" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    releaseCreate();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Add connector" })).not.toBeInTheDocument());
  });
});

it("confirms before leaving an unsaved connector form", async () => {
  function GuardHost() {
    useGuardedNavigation();
    return <Outlet />;
  }
  const router = createMemoryRouter([{
    element: <GuardHost />,
    children: [
      { path: "/workspace/proj/tools", element: <MCPTab workspaceCwd="proj" /> },
      { path: "/workspace/proj/session/s1", element: <h1>Session</h1> },
    ],
  }], { initialEntries: ["/workspace/proj/tools"] });
  render(
    <QueryClientProvider client={queryClient}>
      <FeedbackProvider>
        <RouterProvider router={router} />
      </FeedbackProvider>
    </QueryClientProvider>,
  );

  fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
  fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Lab connector" } });
  await act(async () => router.navigate("/workspace/proj/session/s1"));
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent("Discard unsaved connector changes?");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/workspace/proj/tools"));
  expect(screen.getByLabelText("Name")).toHaveValue("Lab connector");

  await act(async () => router.navigate("/workspace/proj/session/s1"));
  const second = await screen.findByRole("alertdialog");
  fireEvent.click(within(second).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/workspace/proj/session/s1"));
});
