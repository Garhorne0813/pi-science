import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../../lib/client/query-client";
import i18n from "../../i18n";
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
  if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
  if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "PUT") return jsonResponse({ credential_ref: "mcp-paper-search", configured: true, backend: "managed", delivery: "environment", target_name: "NCBI_API_KEY", environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
  return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
};
const fetchMock = vi.fn(defaultFetch);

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
    expect(screen.getByRole("checkbox", { name: "Enable Paper Search" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Test" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add connector" })).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("presents canonical MCP connectors with explicit runtime state", async () => {
    renderTab("/tmp/ws");

    const table = await screen.findByRole("table");
    expect(screen.getByRole("button", { name: "Add connector" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Name" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Description" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Status" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Actions" })).toBeInTheDocument();
    expect(within(table).getByText("Paper Search")).toBeInTheDocument();
    expect(within(table).getByText(/2 tools/)).toBeInTheDocument();
    expect(within(table).getByRole("checkbox", { name: "Enable Paper Search" })).toBeChecked();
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
      if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
      return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
    });
    renderTab("/tmp/ws");

    const toggle = await screen.findByRole("button", { name: "Show details for Paper Search" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    const permission = await screen.findByLabelText(/^Permission for search_pubmed:/);
    const summaryRow = toggle.closest("tr");
    const detailRow = permission.closest("tr");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(summaryRow?.nextElementSibling).toBe(detailRow);

    fireEvent.click(screen.getByRole("button", { name: "Hide details for Paper Search" }));
    expect(screen.queryByLabelText(/^Permission for search_pubmed:/)).not.toBeInTheDocument();
  });

  it("toggles a server with the enabled checkbox", async () => {
    renderTab("/tmp/ws");

    const checkbox = await screen.findByRole("checkbox", { name: "Enable Paper Search" });
    fireEvent.click(checkbox);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/mcp/connectors/mcp-paper-search/settings",
        expect.objectContaining({ method: "PUT", body: expect.stringContaining('"enabled":false') }),
      );
    });
  });

  it("saves connector authentication without displaying the secret again", async () => {
    renderTab(null);
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Paper Search" }));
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
    const secret = await screen.findByLabelText("API key or token");
    await user.type(secret, "first");
    const backend = screen.getByRole("button", { name: /^Credential source:/ });
    const save = screen.getByRole("button", { name: "Save authentication" });
    await user.click(save);

    const toggle = screen.getByRole("checkbox", { name: "Enable Paper Search" });
    const editButton = screen.getByRole("button", { name: "Edit" });
    for (const field of [save, secret, backend, toggle, editButton, screen.getByRole("button", { name: "Add connector" })]) {
      expect(field).toBeDisabled();
    }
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

  it("keeps the Skills-style empty table when no server is configured", async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ connectors: [] }));
    renderTab("/tmp/ws");

    const table = await screen.findByRole("table");
    expect(within(table).getByText("No MCP servers configured.")).toBeInTheDocument();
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
    expect(await screen.findByText(/0 tools/)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Add connector" })).not.toBeInTheDocument();
    finishProbe();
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
    expect(await screen.findByRole("alert")).toHaveTextContent("Credential service unavailable");
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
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

    expect(await screen.findByText("This built-in connector uses public upstream endpoints and does not accept an API key.")).toBeInTheDocument();
    expect(screen.getByText("No key supported")).toBeInTheDocument();
    expect(screen.queryByLabelText("API key or token")).not.toBeInTheDocument();
    expect(screen.getByText("MCP connection: no authentication")).toBeInTheDocument();
  });

  it("renders the MCP management controls in Simplified Chinese", async () => {
    await i18n.changeLanguage("zh-Hans");
    renderTab("/tmp/ws");

    expect(await screen.findByRole("button", { name: "添加连接器" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "状态" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "测试" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "启用 Paper Search" })).toBeChecked();
    expect(screen.getByText("就绪")).toBeInTheDocument();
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
  it("hides the raw launch command for built-in connectors in the detail panel", async () => {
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
      if (url === "/api/mcp/connectors/mcp-paper-search/credential" && method === "GET") return jsonResponse({ credential_ref: null, configured: false, backend: null, delivery: null, target_name: null, environment_variable: null, suggested_delivery: "environment", suggested_target_name: "NCBI_API_KEY" });
      return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
    });
    renderTab("/tmp/ws");

    fireEvent.click(await screen.findByRole("button", { name: /Paper Search/ }));

    expect(await screen.findByText(/Built into Pi-Science/)).toBeInTheDocument();
    expect(screen.queryByText(/tsx/)).not.toBeInTheDocument();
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

    const paperToggle = await screen.findByRole("checkbox", { name: "Enable Paper Search" });
    fireEvent.click(paperToggle);

    const secondToggle = screen.getByRole("checkbox", { name: "Enable Second Server" });
    await waitFor(() => expect(secondToggle).toBeDisabled());
    expect(within(secondToggle.closest("tr") as HTMLElement).getByRole("button", { name: "Test" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add connector" })).toBeDisabled();

    releaseSave();
    await waitFor(() => expect(secondToggle).toBeEnabled());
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
