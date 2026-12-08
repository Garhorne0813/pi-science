import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { SettingsContent } from "./SettingsContent";
import { SettingsDraftProvider } from "./settings-draft";
import { queryClient } from "../../lib/client/query-client";
import { useUiStore } from "../../lib/ui";
import i18n from "../../i18n";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const nativeSnapshot = { backend: "pi_ai_v1", schema_version: 1, revision: 0, config: { providers: {} }, credential_refs: {}, keyless_providers: [], legacy_providers: [], aliases: {}, providers: [] };
const nativeProvider = { id: "user-lab", name: "Lab", configured: true, source: "user", auth_capabilities: { api_key: true, environment: true, keyless: true, subscription: false }, allowed_actions: ["details", "credential", "edit", "disconnect"], editable: true, legacy: false, config: {}, revision: 0, authentication: { source: "managed", resolved: true }, models: [{ id: "model-a", name: "Model A", available: true, contextWindow: 8192, source: "configured" }] };
const putCalls: { url: string; body: unknown }[] = [];

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  if (url === "/api/settings/approval") return Promise.resolve(jsonResponse({ defaultMode: "ask" }));
  if (method === "GET" && url.split("?")[0] === "/api/settings/execution-permissions") {
    return Promise.resolve(jsonResponse({ global: {}, project: {} }));
  }
  if (url === "/api/model-config") return Promise.resolve(jsonResponse(nativeSnapshot));
  if (url === "/api/model-config/catalog") return Promise.resolve(jsonResponse({ revision: 0, providers: [] }));
  if (url.startsWith("/api/provider-views")) return Promise.resolve(jsonResponse({ providers: [] }));
  if (url.startsWith("/api/model-selection/catalog")) return Promise.resolve(jsonResponse({ available_models: [{ id: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash", thinking_levels: ["off", "high", "max"], context_window: 1000000 }] }));
  if (url === "/api/model-selection/default") {
    if (method === "PUT") { putCalls.push({ url, body: JSON.parse(String(init.body)) }); return Promise.resolve(jsonResponse({ scope: "default", selection: JSON.parse(String(init.body)) })); }
    return Promise.resolve(jsonResponse({ scope: "default", selection: { model: null, thinking: "off" } }));
  }
  if (url.startsWith("/api/settings/config")) {
    return Promise.resolve(jsonResponse({
      ok: true,
      providers: [{ id: "deepseek", name: "DeepSeek", has_key: true, models: [{ id: "deepseek/deepseek-flash", name: "DeepSeek V4.1 Flash", provider: "deepseek" }] }],
      available_models: [{ id: "deepseek/deepseek-flash", name: "DeepSeek V4.1 Flash", model: "DeepSeek V4.1 Flash", label: "DeepSeek V4.1 Flash", provider: "deepseek", reasoning: true, thinking_levels: ["high", "max"] }],
      model: "",
      thinking: "high",
    }));
  }
  if (url.startsWith("/api/settings/subagents?")) return Promise.resolve(jsonResponse({ agents: [{ name: "reviewer", path: ".pi/agents/reviewer.md" }] }));
  if (url === "/api/settings/web-access") return Promise.resolve(jsonResponse({ web_access: { search_enabled: true, fetch_enabled: true, provider: "auto", api_keys: {} } }));
  if (url === "/api/mcp/connectors") return Promise.resolve(jsonResponse({ connectors: [] }));
  if (url === "/api/settings/skills" || url.startsWith("/api/settings/skills?cwd=")) {
    return Promise.resolve(jsonResponse({
      skills: [{ skill_id: "alpha", name: "alpha", description: "Analyze alpha data", source: "builtin", enabled: true, validation: { valid: true } }],
      configured: false,
    }));
  }
  return Promise.resolve(jsonResponse({ error: `unhandled ${method} ${url}` }, 404));
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => defaultFetch(String(input), init));

function renderContent(scope: string | null) {
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <SettingsDraftProvider>
          <SettingsContent scope={scope} />
        </SettingsDraftProvider>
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
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => defaultFetch(String(input), init));
  putCalls.length = 0;
  vi.stubGlobal("fetch", fetchMock);
  queryClient.clear();
  useUiStore.setState({ settingsOpen: false, settingsScope: null, settingsSection: "general", settingsMobileMenuOpen: true });
  useUiStore.getState().setPreviewPaneSide("right");
  useUiStore.getState().setPreviewFileTreeSide("left");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SettingsContent", () => {
  it("loads config and exposes the vertical tablist", async () => {
    renderContent(null);
    const nav = await screen.findByRole("tablist", { name: "Settings" });
    expect(nav).toHaveAttribute("aria-orientation", "vertical");
    expect(screen.getByRole("tab", { name: "General & appearance" })).toHaveAttribute("aria-selected", "true");
    const panel = screen.getByRole("tabpanel", { name: "General & appearance" });
    expect(panel).toHaveAttribute("aria-labelledby", "settings-tab-general");
    expect(panel.querySelector(":scope > div > div")).toHaveClass("md:px-0");
    expect(panel.querySelector(":scope > div > div")).not.toHaveClass("md:px-6");
  });

  it("marks the active tab with the elevated raised surface and the rest with hover surfaces", async () => {
    renderContent(null);
    const nav = await screen.findByRole("tablist", { name: "Settings" });
    expect(nav).toHaveClass("gap-1");
    const general = screen.getByRole("tab", { name: "General & appearance" });
    const models = screen.getByRole("tab", { name: "Model connections" });
    expect(general).toHaveClass("bg-surface-raised");
    expect(models).not.toHaveClass("bg-surface-raised");
    expect(models).toHaveClass("hover:bg-surface-hover");
  });

  it("renders the studio control-center sidebar chrome with distinct outline icons", async () => {
    renderContent(null);
    const nav = await screen.findByRole("tablist", { name: "Settings" });
    const aside = nav.closest("aside");
    if (!aside) throw new Error("settings aside not found");
    expect(aside).toHaveClass("flex-1", "px-3", "md:w-[248px]", "md:px-3.5", "md:py-5");
    expect(screen.getByRole("heading", { name: "Settings" })).toHaveClass("font-semibold", "text-text");
    const general = screen.getByRole("tab", { name: "General & appearance" });
    expect(general).toHaveClass("h-11", "w-full", "rounded-card", "px-3", "md:h-9", "md:rounded-input", "md:gap-2.5");
    expect(general).toHaveClass("bg-surface-raised", "text-text");
    expect(screen.getByRole("tab", { name: "Agent Capabilities" })).toHaveClass("hover:bg-surface-hover");
    expect(screen.getByRole("tab", { name: "Project environment" })).toBeInTheDocument();
    // Every nav item uses a different outline icon (distinct svg content).
    const icons = screen.getAllByRole("tab").map((tab) => tab.querySelector("svg")?.innerHTML ?? null);
    expect(icons.every(Boolean)).toBe(true);
    expect(new Set(icons).size).toBe(screen.getAllByRole("tab").length);
  });

  it("moves the close control into the content header, outside the sidebar", async () => {
    renderContent(null);
    const close = (await screen.findAllByLabelText("Close")).at(-1)!;
    const header = close.closest("header");
    if (!header) throw new Error("close button is not inside a header");
    expect(header).toHaveClass("sticky", "top-0");
    const aside = screen.getByRole("tablist", { name: "Settings" }).closest("aside");
    expect(aside?.contains(close)).toBe(false);
    // 32px circular close button in the sticky studio header.
    expect(close).toHaveClass("h-8", "w-8", "rounded-full", "hover:bg-surface-hover");
  });

  it("persists the selected conversation order and file-tree position", async () => {
    renderContent(null);
    const order = await screen.findByLabelText(/Conversation and preview layout/);

    fireEvent.pointerDown(order);
    fireEvent.click(order);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Preview · Conversation" }));

    expect(useUiStore.getState().previewPaneSide).toBe("left");
    expect(window.localStorage.getItem("pi-science.layout.previewPaneSide")).toBe('"left"');

    const treeSide = screen.getByLabelText(/File tree position/);
    fireEvent.pointerDown(treeSide);
    fireEvent.click(treeSide);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Right of preview" }));

    expect(useUiStore.getState().previewFileTreeSide).toBe("right");
    expect(window.localStorage.getItem("pi-science.layout.previewFileTreeSide")).toBe('"right"');
  });

  it("switches tabs and resets aria-selected", async () => {
    renderContent(null);
    await screen.findByRole("tablist", { name: "Settings" });
    fireEvent.click(screen.getByRole("tab", { name: "Model connections" }));
    expect(screen.getByRole("tab", { name: "Model connections" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "General & appearance" })).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("tabpanel", { name: "Model connections" })).toHaveAttribute("aria-labelledby", "settings-tab-models");
    expect(await screen.findByText("My model services")).toBeInTheDocument();
  });

  it("shows global Network scope when opened from a workspace and restores workspace scope on other tabs", async () => {
    renderContent("/lab/project");
    await screen.findByRole("tablist", { name: "Settings" });
    expect(screen.getByText("This device")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Network access rules" }));
    expect(screen.getByText("All projects")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Compute resources" }));
    expect(screen.getByText("Current project")).toBeInTheDocument();
  });

  it("opens global web search settings from a workspace", async () => {
    renderContent("/lab/project");
    await screen.findByRole("tablist", { name: "Settings" });
    fireEvent.click(screen.getByRole("tab", { name: "Web access" }));
    expect(await screen.findByRole("switch", { name: "Enable web search" })).toBeChecked();
    expect(screen.getByText("All projects")).toBeInTheDocument();
  });

  it("shows separate Built-in, User and Project Skills sections inside Settings", async () => {
    renderContent(null);
    await screen.findByRole("tablist", { name: "Settings" });
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    expect(await screen.findByRole("switch", { name: "Enable alpha" })).toBeChecked();
    expect(screen.getByRole("heading", { name: "Built-in Skills" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "User Skills" })).toBeInTheDocument();
    expect(screen.queryByText("Analyze alpha data")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show details for alpha" }));
    expect(screen.getByText("Analyze alpha data")).toBeVisible();
    expect(screen.getByRole("button", { name: "View alpha" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Delete alpha" })).not.toBeInTheDocument();
    expect(screen.queryByText("Scientific Environment")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Project Skills" })).toBeInTheDocument();
  });

  it("uses Core capabilities and links to MCP without obsolete extension requests", async () => {
    renderContent(null);
    expect(screen.queryByRole("tab", { name: "Extensions" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("tab", { name: "Agent Capabilities" }));
    expect(await screen.findByText(/no Pi extension installation is required/)).toBeInTheDocument();
    expect(screen.queryByText("Installed Extensions")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Manage MCP connectors" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "MCP connectors" })).toHaveAttribute("aria-selected", "true"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "MCP connectors" })).toHaveFocus());
    const requests = fetchMock.mock.calls.map(([url]) => String(url));
    expect(requests.some((url) => /extensions|web-access|agent-profiles|settings\/config/.test(url))).toBe(false);
  });

  it("describes Core capabilities consistently in Chinese", async () => {
    await i18n.changeLanguage("zh-Hans");
    try {
      renderContent(null);
      fireEvent.click(await screen.findByRole("tab", { name: "智能体能力" }));
      expect(await screen.findByText(/无需安装 Pi 扩展/)).toBeInTheDocument();
      expect(screen.queryByText("已安装扩展")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "管理 MCP 连接器" })).toBeInTheDocument();
    } finally { await i18n.changeLanguage("en"); }
  });

  it("lists workspace subagent files without unsupported mutation controls", async () => {
    renderContent("/lab/project");
    fireEvent.click(await screen.findByRole("tab", { name: "Agent Capabilities" }));
    expect(await screen.findByText("reviewer")).toBeInTheDocument();
    expect(screen.getByText(".pi/agents/reviewer.md")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New subagent" })).not.toBeInTheDocument();
    expect(screen.queryByText("Fork parent")).not.toBeInTheDocument();
  });

  it("supports arrow-key navigation between tabs", async () => {
    renderContent(null);
    const nav = await screen.findByRole("tablist", { name: "Settings" });
    const general = screen.getByRole("tab", { name: "General & appearance" });
    general.focus();
    fireEvent.keyDown(nav, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Model connections" })).toHaveAttribute("aria-selected", "true"));
    // Keyboard navigation moves focus into the newly activated tab.
    await waitFor(() => expect(screen.getByRole("tab", { name: "Model connections" })).toHaveFocus());
    fireEvent.keyDown(nav, { key: "End" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Compute resources" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.keyDown(nav, { key: "ArrowUp" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Project environment" })).toHaveAttribute("aria-selected", "true"));
    fireEvent.keyDown(nav, { key: "Home" });
    await waitFor(() => expect(screen.getByRole("tab", { name: "General & appearance" })).toHaveAttribute("aria-selected", "true"));
  });

  it("keeps runtime model controls out of Settings", async () => {
    renderContent(null);
    fireEvent.click(await screen.findByRole("tab", { name: "Model connections" }));
    expect(await screen.findByText("My model services")).toBeInTheDocument();
    expect(screen.queryByText("Default model")).not.toBeInTheDocument();
    expect(screen.queryByText("Thinking Level")).not.toBeInTheDocument();
    expect(screen.queryByText("Context Management")).not.toBeInTheDocument();
  });

  it("opens Agent with context management controls", async () => {
    renderContent(null);
    fireEvent.click(await screen.findByRole("tab", { name: "Agent behavior" }));
    expect(await screen.findByText("Context Management")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Default model for new conversations" })).toBeInTheDocument();
    expect(screen.getByText(/Defaults apply to new conversations/)).toBeInTheDocument();
    expect(screen.queryByText(/Configured model defaults/)).not.toBeInTheDocument();
  });
  it("uses a single keyboard tab stop in the navigation and links Agent to model connections", async () => {
    renderContent("/lab/project");
    const nav = await screen.findByRole("tablist", { name: "Settings" });
    expect(nav.querySelectorAll('button[tabindex="0"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole("tab", { name: "Agent behavior" }));
    expect(screen.getByRole("tab", { name: "General & appearance" })).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("tab", { name: "Agent behavior" })).toHaveAttribute("tabindex", "0");
    fireEvent.click(await screen.findByRole("button", { name: "Manage models" }));
    expect(screen.getByRole("tab", { name: "Model connections" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.getByRole("tab", { name: "Model connections" })).toHaveFocus());
    expect(screen.getByText("All projects")).toBeInTheDocument();
  });

  it("reloads a repaired native credential before the settings cache TTL expires", async () => {
    let repaired = false;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === "/api/model-config/catalog") return jsonResponse({ revision: 0, providers: [{ ...nativeProvider, authentication: { source: repaired ? "managed" : "unconfigured", resolved: repaired }, models: [{ ...nativeProvider.models[0], available: repaired }] }] });
      if (url === "/api/model-config/providers/user-lab/credential" && init.method === "PUT") { repaired = true; return jsonResponse({ ok: true, revision: 1, runtime: "published" }); }
      return defaultFetch(url, init);
    });
    renderContent(null); fireEvent.click(await screen.findByRole("tab", { name: "Model connections" }));
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Lab actions" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage credentials" }));
    const dialog = screen.getByRole("dialog", { name: "Lab · Manage credentials" });
    fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: "test-repair-key" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Ready")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("keeps General and Skills usable while model configuration is delayed", async () => {
    let resolveModel!: (response: Response) => void;
    const modelResponse = new Promise<Response>((resolve) => { resolveModel = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => String(input) === "/api/model-config" ? modelResponse : defaultFetch(String(input), init));
    renderContent(null);
    expect(screen.getByRole("button", { name: "Light" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Model connections" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/model-config")).toHaveLength(1));
    fireEvent.click(screen.getByRole("tab", { name: "General & appearance" }));
    fireEvent.click(screen.getByRole("button", { name: "Dark" }));
    expect(useUiStore.getState().theme).toBe("dark");
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Skills" }));
    expect(await screen.findByRole("switch", { name: "Enable alpha" })).toBeChecked();
    await act(async () => resolveModel(jsonResponse(nativeSnapshot)));
  });

  it("isolates model loading errors from General and supports retry", async () => {
    let attempts = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (String(input) === "/api/model-config" && ++attempts <= 2) return jsonResponse({ error: "Catalog unavailable" }, 400);
      return defaultFetch(String(input), init);
    });
    renderContent(null);
    fireEvent.click(screen.getByRole("tab", { name: "Model connections" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Catalog unavailable");
    fireEvent.click(screen.getByRole("tab", { name: "General & appearance" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Light" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Model connections" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Catalog unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
    expect(await screen.findByText("My model services")).toBeInTheDocument();
    expect(attempts).toBe(3);
  });

  it("manages defaults while context loading is stalled and after it fails", async () => {
    let release!: (response: Response) => void;
    const context = new Promise<Response>((resolve) => { release = resolve; });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => String(input).startsWith("/api/settings/config") ? context : defaultFetch(String(input), init));
    renderContent(null);
    fireEvent.click(screen.getByRole("tab", { name: "Agent behavior" }));
    const model = await screen.findByRole("button", { name: /^Default model:/ });
    await waitFor(() => expect(model).toBeEnabled());
    expect(screen.getByText("Loading context settings…")).toBeInTheDocument();
    await act(async () => release(jsonResponse({ error: "context unavailable" }, 400)));
    expect(await screen.findByRole("alert")).toHaveTextContent("Context settings could not load: context unavailable");
    expect(model).toBeEnabled();
    fireEvent.pointerDown(model); fireEvent.click(model);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "DeepSeek V4.1 Flash" }));
    await waitFor(() => expect(putCalls).toContainEqual({ url: "/api/model-selection/default", body: { model: "deepseek/deepseek-flash", thinking: "off" } }));
    expect(await screen.findByText(/Default model saved. Context settings could not refresh/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save default model" })).not.toBeInTheDocument();
  });

  it.each(["save", "delete"])("propagates native credential %s failures to the open dialog", async (operation) => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (String(input) === "/api/model-config/catalog") return jsonResponse({ revision: 0, providers: [nativeProvider] });
      if (String(input) === "/api/model-config/providers/user-lab/credential") return jsonResponse({ error: "Credential write failed" }, 500);
      return defaultFetch(String(input), init);
    });
    renderContent(null); fireEvent.click(screen.getByRole("tab", { name: "Model connections" }));
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Lab actions" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manage credentials" }));
    const dialog = screen.getByRole("dialog", { name: "Lab · Manage credentials" });
    if (operation === "save") fireEvent.change(within(dialog).getByLabelText("API key"), { target: { value: "retained-test-key" } });
    else {
      const credentialSource = within(dialog).getByRole("button", { name: /Credential source/ });
      fireEvent.pointerDown(credentialSource, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(credentialSource);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "Remove credential binding" }));
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Credential write failed");
    expect(dialog).toBeInTheDocument();
    if (operation === "save") expect(within(dialog).getByLabelText("API key")).toHaveValue("retained-test-key");
  });

});
