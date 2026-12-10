import { settingsSchema } from "@pi-science/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { FeedbackContext } from "../feedback/feedback-context";
import { SettingsDialog } from "./SettingsDialog";
import { queryClient } from "../../lib/client/query-client";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import i18n from "../../i18n";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type MediaListener = (event: { matches: boolean }) => void;

/** Drives the drawer/dialog breakpoint the same way a window resize does. */
function installCompactMatchMedia(compact: boolean) {
  const listeners = new Set<MediaListener>();
  let matches = compact;
  const media = (query: string) => ({
    get matches() {
      return query.includes("max-width: 767px") ? matches : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: MediaListener) => listeners.add(listener),
    removeEventListener: (_type: string, listener: MediaListener) => listeners.delete(listener),
    addListener: (listener: MediaListener) => listeners.add(listener),
    removeListener: (listener: MediaListener) => listeners.delete(listener),
    dispatchEvent: () => false,
  });
  vi.stubGlobal("matchMedia", media);
  return (next: boolean) => {
    matches = next;
    act(() => {
      for (const listener of listeners) listener({ matches: next });
    });
  };
}

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  if (url === "/api/memory/settings") return Promise.resolve(jsonResponse({...settingsSchema.parse({}),revision:0}));
  if (url.startsWith("/api/provider-views")) return Promise.resolve(jsonResponse({ providers: [] }));
  if (url === "/api/settings/network" && method === "GET") {
    return Promise.resolve(jsonResponse({ revision: 0, rules: [], profiles: { analysis: { allowedDomains: [], deniedDomains: [] }, mcp: { allowedDomains: [], deniedDomains: [] } } }));
  }
  if (url === "/api/mcp/connectors") return Promise.resolve(jsonResponse({ connectors: [] }));
  if (url.startsWith("/api/settings/config")) {
    return Promise.resolve(jsonResponse({ ok: true, providers: [], available_models: [], model: "", thinking: "high" }));
  }
  return Promise.resolve(jsonResponse({ error: `unhandled ${method} ${url}` }, 404));
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => defaultFetch(String(input), init));

function renderDialog() {
  return render(
    <QueryClientProvider client={queryClient}>
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <SettingsDialog />
      </FeedbackContext.Provider>
    </QueryClientProvider>,
  );
}

function openSettings(scope: string | null): void {
  act(() => useUiStore.getState().openSettings(scope));
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  cleanup();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  queryClient.clear();
  useUiStore.setState({ settingsOpen: false, settingsScope: null, });
  useRuntimeStore.setState({ pendingInteraction: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SettingsDialog", () => {
  it("renders nothing while closed", () => {
    renderDialog();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens with the global scope label", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(await screen.findByText("This device")).toBeInTheDocument();
  });

  it("shows the workspace scope label when opened from a workspace", async () => {
    renderDialog();
    act(() => useUiStore.getState().openSettings("proj", "compute"));
    await screen.findByRole("dialog");
    expect(await screen.findByText("Current project")).toBeInTheDocument();
  });

  it("opens with the studio-sized desktop dialog host", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveClass("ui-dialog");
  });

  it("closes on Escape", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(useUiStore.getState().settingsOpen).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on overlay click", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    fireEvent.pointerDown(dialog);
    fireEvent.pointerUp(dialog);
    fireEvent.click(dialog);
    await waitFor(() => expect(useUiStore.getState().settingsOpen).toBe(false));
  });

  it("does not close when clicking inside the panel", async () => {
    renderDialog();
    openSettings(null);
    await screen.findByRole("dialog");
    const insideText = await screen.findByText("This device");
    fireEvent.pointerDown(insideText);
    fireEvent.pointerUp(insideText);
    fireEvent.click(insideText);
    expect(useUiStore.getState().settingsOpen).toBe(true);
  });

  it("closes via the X button", async () => {
    renderDialog();
    openSettings(null);
    await screen.findByRole("dialog");
    fireEvent.click(screen.getAllByLabelText("Close")[0]);
    await waitFor(() => expect(useUiStore.getState().settingsOpen).toBe(false));
  });

  it("switches tabs through the vertical navigation", async () => {
    renderDialog();
    openSettings(null);
    await screen.findByRole("dialog");
    const modelsTab = await screen.findByRole("tab", { name: "Model connections" });
    fireEvent.click(modelsTab);
    expect(await screen.findByText("My model services")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Model connections" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: "General & appearance" })).toHaveAttribute("aria-selected", "false");
  });

  it("auto-closes when an extension interaction arrives", async () => {
    renderDialog();
    openSettings(null);
    await screen.findByRole("dialog");
    act(() => {
      useRuntimeStore.setState({
        pendingInteraction: { requestId: "r1", method: "confirm", title: "Confirm", message: "proceed?" },
      });
    });
    await waitFor(() => expect(useUiStore.getState().settingsOpen).toBe(false));
  });

  it("stays closed when an interaction arrives while the dialog is closed", async () => {
    renderDialog();
    act(() => {
      useRuntimeStore.setState({
        pendingInteraction: { requestId: "r1", method: "confirm", title: "Confirm", message: "proceed?" },
      });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useUiStore.getState().settingsOpen).toBe(false);
  });

  it("restores focus to the trigger element after closing", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.appendChild(trigger);
    try {
      trigger.focus();
      renderDialog();
      openSettings(null);
      await screen.findByRole("dialog");
      act(() => useUiStore.getState().closeSettings());
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      document.body.removeChild(trigger);
    }
  });

  it("moves focus into the panel when opened", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("keeps the dialog top-layer modal without inert leakage", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(await screen.findByRole("tab", { name: "General & appearance" })).toBeInTheDocument();
  });

  it("keeps the close button in the panel's normal tab order", async () => {
    renderDialog();
    openSettings(null);
    const dialog = await screen.findByRole("dialog");
    // The close control sits between the sidebar tabs and the content
    // controls, so it must stay part of the focusable sequence.
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ));
    const labels = focusables.map((el) => el.getAttribute("aria-label") ?? el.textContent ?? "");
    const generalIndex = labels.indexOf("General & appearance");
    const closeIndex = labels.lastIndexOf("Close");
    const panelOrderIndex = labels.findIndex((label) => label.includes("Conversation and preview layout"));
    const treeSideIndex = labels.findIndex((label) => label.includes("File tree position"));
    expect(generalIndex).toBeGreaterThanOrEqual(0);
    expect(closeIndex).toBeGreaterThan(generalIndex);
    expect(panelOrderIndex).toBeGreaterThan(closeIndex);
    expect(treeSideIndex).toBeGreaterThan(panelOrderIndex);
  });
});

it('opens the requested Memory section directly and resets ordinary Settings entry to General',async()=>{
  renderDialog();act(()=>useUiStore.getState().openSettings('project','memory'));
  expect(await screen.findByRole('tab',{name:'Research memory'})).toHaveAttribute('aria-selected','true');
  expect(await screen.findByRole('switch',{name:'Memory enabled'})).toBeInTheDocument();
  expect(fetchMock.mock.calls.some(([url])=>url==='/api/memory/settings')).toBe(true);
  act(()=>useUiStore.getState().closeSettings());act(()=>useUiStore.getState().openSettings('project'));
  expect(await screen.findByRole('tab',{name:'General & appearance'})).toHaveAttribute('aria-selected','true');
});

describe("settings host across the drawer/dialog breakpoint", () => {
  it("keeps a network draft and an in-flight save across 768 -> 767 -> 768", async () => {
    const setCompact = installCompactMatchMedia(false);
    let releasePost!: () => void;
    let saved = false;
    const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
    const savedRules = () => [{ profile: "analysis", domain: "draft.example.org", decision: "allow", createdAt: "2025-01-01T00:00:00.000Z" }];
    const networkBody = () => ({
      revision: saved ? 1 : 0,
      rules: saved ? savedRules() : [],
      profiles: { analysis: { allowedDomains: [], deniedDomains: [] }, mcp: { allowedDomains: [], deniedDomains: [] } },
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method || "GET").toUpperCase();
      if (url === "/api/settings/network" && method === "POST") {
        await postGate;
        saved = true;
        return jsonResponse(networkBody());
      }
      if (url === "/api/settings/network" && method === "GET") return jsonResponse(networkBody());
      return defaultFetch(url, init);
    });

    renderDialog();
    openSettings(null);
    fireEvent.click(await screen.findByRole("tab", { name: "Network access rules" }));
    fireEvent.change(await screen.findByLabelText("HTTP(S) URL, hostname or private IPv4 address"), { target: { value: "draft.example.org" } });
    const dialogNode = screen.getByRole("dialog", { name: "Settings" });
    const tablistNode = screen.getByRole("tablist");

    // The same host and the same subtree survive the breakpoint in both
    // directions: nothing remounts, so ordinary component state is enough.
    setCompact(true);
    expect(await screen.findByLabelText("HTTP(S) URL, hostname or private IPv4 address")).toHaveValue("draft.example.org");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialogNode);
    expect(screen.getByRole("tablist")).toBe(tablistNode);
    setCompact(false);
    expect(await screen.findByLabelText("HTTP(S) URL, hostname or private IPv4 address")).toHaveValue("draft.example.org");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialogNode);
    expect(screen.getByRole("tablist")).toBe(tablistNode);

    fireEvent.click(screen.getByRole("button", { name: "Save permission" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save permission" })).toBeDisabled());

    // The in-flight save keeps its busy state and its draft across the swap.
    setCompact(true);
    expect(await screen.findByLabelText("HTTP(S) URL, hostname or private IPv4 address")).toHaveValue("draft.example.org");
    expect(screen.getByRole("button", { name: "Save permission" })).toBeDisabled();

    act(() => releasePost());
    expect(await screen.findByText("draft.example.org")).toBeInTheDocument();
    expect(screen.getByLabelText("HTTP(S) URL, hostname or private IPv4 address")).toHaveValue("");
  });

  it("keeps a single in-flight settings config load across 768 -> 767 -> 768", async () => {
    const setCompact = installCompactMatchMedia(false);
    let releaseConfig!: (value: unknown) => void;
    const configGate = new Promise<unknown>((resolve) => { releaseConfig = resolve; });
    let configCalls = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/config")) {
        configCalls += 1;
        return jsonResponse(await configGate);
      }
      return defaultFetch(url, init);
    });

    renderDialog();
    act(() => useUiStore.getState().openSettings(null, "agent"));
    expect(await screen.findByText("Loading context settings…")).toBeInTheDocument();
    const dialogNode = screen.getByRole("dialog", { name: "Settings" });

    // The host must not rebuild SettingsContent: a second instance would issue
    // its own config request and drop this one's result.
    setCompact(true);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialogNode);
    expect(screen.getByText("Loading context settings…")).toBeInTheDocument();
    setCompact(false);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialogNode);

    await act(async () => { releaseConfig({ ok: true, providers: [], available_models: [], model: "", thinking: "high" }); });
    expect(await screen.findByRole("heading", { name: "Context Management" })).toBeInTheDocument();
    expect(screen.queryByText("Loading context settings…")).not.toBeInTheDocument();
    expect(configCalls).toBe(1);
  });

  it("keeps an MCP connector form draft across resize until leaving its tab", async () => {
    const setCompact = installCompactMatchMedia(false);
    renderDialog();
    openSettings(null);
    fireEvent.click(await screen.findByRole("tab", { name: "MCP connectors" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Lab connector" } });
    fireEvent.change(screen.getByLabelText("ID"), { target: { value: "lab-connector" } });

    setCompact(true);
    expect(await screen.findByLabelText("Name")).toHaveValue("Lab connector");
    expect(screen.getByLabelText("ID")).toHaveValue("lab-connector");

    setCompact(false);
    expect(await screen.findByLabelText("Name")).toHaveValue("Lab connector");
    expect(screen.getByLabelText("ID")).toHaveValue("lab-connector");

    act(() => useUiStore.getState().openSettings(null, "network"));
    expect(await screen.findByRole("heading", { name: "Network access rules" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    act(() => useUiStore.getState().openSettings(null, "mcp"));
    fireEvent.click(await screen.findByRole("button", { name: "Add connector" }));
    expect(screen.getByLabelText("Name")).toHaveValue("");
  });

  it.each(["reopen", "scope change"])("keeps credential writes exclusive across a Settings %s", async (transition) => {
    const credentialUrl = "/api/mcp/connectors/lab/credential";
    const settingsUrl = "/api/mcp/connectors/lab/settings";
    let revision = 1;
    let finishSave!: () => void;
    const pendingSave = new Promise<void>((resolve) => { finishSave = resolve; });
    const credential = () => ({
      capability: "optional", configured: revision > 1, credential_ref: revision > 1 ? "lab" : null,
      backend: "managed", delivery: "bearer", target_name: "Authorization",
    });
    fetchMock.mockImplementation(async (input, init = {}) => {
      const url = String(input);
      if (url === credentialUrl) {
        if (init.method === "PUT") {
          await pendingSave;
          revision = 2;
        }
        return jsonResponse(credential());
      }
      if (url.startsWith("/api/mcp/connectors/lab/tools")) return jsonResponse({ tools: [], cached_at: null });
      if (url === settingsUrl) return jsonResponse({ ok: true });
      if (url === "/api/mcp/connectors") return jsonResponse({ connectors: [{
        connector_id: "lab", name: "lab", display_name: "Lab connector", description: "",
        source: "custom", transport: "streamable_http", endpoint_url: "https://example.org/mcp",
        args: [], runtime_config: {}, settings: { enabled: true, revision, include_tools: [], exclude_tools: [], approval_mode: "ask" },
        revision, runtime_state: "ready", auth_state: "not-required", tool_count: 0,
      }] });
      return defaultFetch(url, init);
    });
    renderDialog();
    act(() => useUiStore.getState().openSettings(null, "mcp"));
    const firstDialog = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(await screen.findByRole("button", { name: "Show details for Lab connector" }));
    fireEvent.click(await screen.findByText("Optional access credential"));
    fireEvent.change(await screen.findByLabelText("API key or token"), { target: { value: "test-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save authentication" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(credentialUrl, expect.objectContaining({ method: "PUT" })));

    if (transition === "reopen") {
      act(() => useUiStore.getState().closeSettings());
      expect(firstDialog).not.toBeInTheDocument();
    }
    act(() => useUiStore.getState().openSettings(transition === "reopen" ? null : "project", "mcp"));
    const toggle = await screen.findByRole("switch", { name: "Enable Lab connector" });
    expect(screen.getByRole("dialog", { name: "Settings" })).not.toBe(firstDialog);
    expect(screen.getByRole("button", { name: "Add connector" })).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(toggle);
    expect(fetchMock.mock.calls.some(([url]) => url === settingsUrl)).toBe(false);

    await act(async () => finishSave());
    await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(toggle);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(settingsUrl, expect.objectContaining({
      method: "PUT", body: expect.stringContaining('"revision":2'),
    })));
    await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled"));
  });

  it("moves to an externally requested section in place without remounting the open dialog", async () => {
    let configCalls = 0;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.startsWith("/api/settings/config")) {
        configCalls += 1;
        return jsonResponse({ ok: true, providers: [], available_models: [], model: "", thinking: "high" });
      }
      if (url === "/api/settings/web-access") {
        return jsonResponse({ web_access: { search_enabled: true, fetch_enabled: true, provider: "brave", api_keys: {} }, session_replacements: [] });
      }
      return defaultFetch(url, init);
    });
    renderDialog();
    act(() => useUiStore.getState().openSettings(null, "agent"));
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    await screen.findByRole("heading", { name: "Context Management" });

    fireEvent.click(screen.getByRole("tab", { name: "Network access rules" }));
    const hostname = await screen.findByLabelText("HTTP(S) URL, hostname or private IPv4 address");
    fireEvent.change(hostname, { target: { value: "draft.example.org" } });
    expect(useUiStore.getState().settingsSection).toBe("network");

    act(() => useUiStore.getState().openSettings(null, "agent"));
    await screen.findByRole("heading", { name: "Context Management" });
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);
    expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/api/settings/network" && init?.method === "POST")).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "Network access rules" }));
    expect(await screen.findByLabelText("HTTP(S) URL, hostname or private IPv4 address")).toHaveValue("");

    act(() => useUiStore.getState().openSettings(null, "web-search"));
    expect(await screen.findByRole("heading", { name: "Web access" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Settings" })).toBe(dialog);
    expect(configCalls).toBe(1);
  });
});
