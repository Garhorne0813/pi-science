import { blankComposerDraftKey } from "../../lib/client/session-key";
/**
 * Characterization tests for LiveSessionPage.
 *
 * These lock in CURRENT observable behavior of the five highest-risk composer /
 * turn-effect behaviors so the planned LiveSessionPage split can be verified as
 * behavior-preserving. They deliberately do NOT assert what the behavior *should*
 * be — if one of these looks wrong, change the component first and then the test.
 *
 * Covered:
 *   a. composer send-failure restore (and the skip-restore-when-user-retyped path)
 *   b. IME composition Enter guard (including the compositionend setTimeout(0))
 *   c. turn-completion effects (auto-preview + follow-up suggestions state machine)
 *   d. model/thinking optimistic update and rollback on save failure
 *   e. slash-command dispatcher (/compact, /export, unknown falls through to send)
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Ref } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import type { VirtuosoHandle } from "react-virtuoso";

const { virtuosoProps } = vi.hoisted(() => ({ virtuosoProps: [] as Array<Record<string, unknown>> }));
vi.mock("react-virtuoso", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-virtuoso")>();
  const React = await import("react");
  const Virtuoso = React.forwardRef((props: Record<string, unknown>, ref) => {
    virtuosoProps.push(props);
    return React.createElement(actual.Virtuoso, { ...props, ref: ref as Ref<VirtuosoHandle> });
  });
  return { ...actual, Virtuoso };
});

vi.mock("../../components/conversation/ModelControlMenu", () => ({
  // The real menu is a Radix dropdown; the behaviors under test are the page's
  // handlers, so the mock only exposes the props they are driven through.
  ModelControlMenu: (props: {
    models: Array<{ id: string }>;
    selectedModel: string;
    thinking: string;
    disabled?: boolean;
    needsModelSwitch?: boolean;
    onModelChange: (model: string) => void;
    onThinkingChange: (level: string) => void;
  }) => (
    <div data-testid="model-control" data-model={props.selectedModel} data-thinking={props.thinking} data-disabled={String(!!props.disabled)} data-needs-model-switch={String(!!props.needsModelSwitch)}>
      {props.models.map((model) => (
        <button key={model.id} type="button" onClick={() => props.onModelChange(model.id)}>{`pick ${model.id}`}</button>
      ))}
      <button type="button" onClick={() => props.onThinkingChange("low")}>pick thinking low</button>
    </div>
  ),
}));

vi.mock("./RunsPage", () => ({
  RunsPage: () => <div>Execution ledger</div>,
}));

import { LiveSessionPage } from "./LiveSessionPage";
import { WorkspaceProvider } from "../../lib/workspace";
import { FeedbackContext } from "../../components/feedback/feedback-context";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { queryClient } from "../../lib/client/query-client";
import { promptContentDigest, saveLocalPromptRequest } from "../../lib/client/prompt-request-cache";
import type { PendingInteraction, PendingQuestionnaire } from "../../lib/agent-runtime";
import i18n from "../../i18n";
import type { ThreadBlock } from "../../types/thread";

const CWD = "proj";
const SESSION_ID = "s1";

const MODELS = [
  { id: "prov/m1", provider: "prov", model: "m1", label: "M1", thinking_levels: ["low", "high"] },
  { id: "prov/m2", provider: "prov", model: "m2", label: "M2", thinking_levels: ["low", "medium"] },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Per-test fetch overrides, consulted before the defaults. */
let overrides: Array<(url: string, init: RequestInit) => Promise<Response> | null> = [];

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  if (url.startsWith("/api/model-selection/catalog")) {
    return Promise.resolve(jsonResponse({ ok: true, available_models: MODELS, model: "prov/m1", thinking: "high" }));
  }
  if (url.startsWith("/api/settings/subagents/discovery")) {
    return Promise.resolve(jsonResponse({ agents: [
      { name: "reviewer", description: "Review work", source: "builtin" },
      { name: "explorer", description: "Gather context", source: "builtin" },
    ] }));
  }
  if (url.startsWith("/api/sessions/s1/messages/index")) {
    return Promise.resolve(jsonResponse({ messages: [], snapshot_version: "" }));
  }
  if (url.startsWith("/api/sessions/s1/stats")) {
    return Promise.resolve(jsonResponse({ ok: true, stats: {
      userMessages: 2,
      assistantMessages: 2,
      toolCalls: 3,
      toolResults: 3,
      totalMessages: 7,
      tokens: { input: 1000, output: 500, cacheRead: 800, cacheWrite: 0, total: 1500 },
      llmMs: 3000,
      toolMs: 1000,
      ttftMs: 200,
      ttftSteps: 2,
      decodeMs: 2500,
    } }));
  }
  if (url.includes("/commands?")) return Promise.resolve(jsonResponse({ commands: [] }));
  if (url.startsWith("/api/model-selection/default")) return Promise.resolve(jsonResponse({ scope: "default", selection: { model: "prov/m1", thinking: "high" } }));
  if (url.includes("/model-selection?")) {
    const sessionId = url.match(/sessions\/([^/]+)/)?.[1];
    return Promise.resolve(jsonResponse({ scope: "session", session_id: sessionId, selection: method === "PUT" ? JSON.parse(String(init.body)) : { model: "prov/m1", thinking: "high" } }));
  }
  if (method === "POST" && url.includes("/compact")) return Promise.resolve(jsonResponse({ ok: true }));
  return Promise.resolve(jsonResponse({ error: `unhandled ${method} ${url}` }, 404));
}

const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  for (const override of overrides) {
    const response = override(url, init);
    if (response) return response;
  }
  return defaultFetch(url, init);
});

function agentBlock(id: string, text: string): ThreadBlock {
  return { kind: "agent", id, parts: [{ id: `${id}-p0`, text }] };
}

function userBlock(id: string, text: string): ThreadBlock {
  return { kind: "user", id, text, timestamp: new Date().toISOString() };
}

function toolBlock(callId: string): ThreadBlock {
  return { kind: "tool", id: `tool-${callId}`, callId, tool: "bash", status: "done", output: "ok" };
}

function publishedArtifactBlock(path: string): ThreadBlock {
  return {
    kind: "status-line",
    id: `artifact-${path}`,
    text: `Published artifact: ${path}`,
    level: "done",
    path,
  };
}

function turnArtifactSummaryBlock(agentId: string, path: string): ThreadBlock {
  return {
    kind: "artifact-summary",
    id: `turn-artifacts-${agentId}`,
    turnId: `turn-${agentId}`,
    assistantMessageId: agentId,
    artifacts: [{ path, kind: "image", mime: "image/png", size: 10 }],
  };
}

/** IntersectionObserver stub that captures its callback so tests can drive
 *  the rail highlight logic manually (jsdom has no IO implementation). */
class IOStub {
  static instances: IOStub[] = [];
  cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
    IOStub.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function textarea(): HTMLTextAreaElement {
  const element = document.querySelector("textarea");
  if (!element) throw new Error("composer textarea not mounted");
  return element;
}

function sendButton(): HTMLElement {
  return screen.getByLabelText("Send message");
}

function renderPage(search = "", sessionId = SESSION_ID) {
  return render(
    <QueryClientProvider client={queryClient}>
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter initialEntries={[`/workspace/${CWD}/session/${sessionId}${search}`]}>
          <Routes>
            {/* The app mounts WorkspaceProvider around the route tree (app/router.tsx). */}
            <Route path="/workspace/:cwd/session/:sessionId" element={<WorkspaceProvider><LiveSessionPage /></WorkspaceProvider>} />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>
    </QueryClientProvider>,
  );
}

function renderWorkspaceLanding(toast = vi.fn()) {
  return render(
    <QueryClientProvider client={queryClient}>
      <FeedbackContext.Provider value={{ toast, confirm: async () => true }}>
        <MemoryRouter initialEntries={[`/workspace/${CWD}`]}>
          <Routes>
            <Route path="/workspace/:cwd" element={<WorkspaceProvider><LiveSessionPage /></WorkspaceProvider>} />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>
    </QueryClientProvider>,
  );
}

/** A landing route whose workspace can change without remounting the page. */
function renderSwitchableLanding() {
  let navigate: ((path: string) => void) | null = null;
  function RouteHandle() {
    navigate = useNavigate();
    return null;
  }
  render(
    <QueryClientProvider client={queryClient}>
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter initialEntries={[`/workspace/${CWD}`]}>
          <RouteHandle />
          <Routes>
            <Route path="/workspace/:cwd" element={<WorkspaceProvider><LiveSessionPage /></WorkspaceProvider>} />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>
    </QueryClientProvider>,
  );
  return (path: string) => navigate!(path);
}

/** Render and wait until the model list has loaded (handleSend no-ops without it). */
async function renderReady() {
  const view = renderPage();
  await screen.findByTestId("model-control");
  return view;
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  overrides = [];
  virtuosoProps.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  IOStub.instances = [];
  vi.stubGlobal("IntersectionObserver", IOStub);
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollBy = vi.fn();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    onchange: null,
    dispatchEvent: vi.fn(),
  }));
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
  });
  queryClient.clear();
  useUiStore.setState({ inspectorOpen: false, inspectorData: null, workspaceReferences: [], settingsOpen: false, settingsScope: null, });
  useRuntimeStore.setState({
    status: "ready",
    client: null,
    sessions: [{ id: SESSION_ID, cwd: CWD, name: "Session" }],
    activeSessionId: SESSION_ID,
    cwd: CWD,
    thread: { blocks: [], index: {}, loaded: true },
    historyCursor: null,
    historyHasMore: false,
    historyLoading: false,
    historySnapshotVersion: "",
    working: false,
    model: "prov/m1",
    thinking: "high",
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    compactionEnabled: true,
    compactionThresholdPercent: null,
    sessionStats: null,
    pendingInteraction: null,
    pendingQuestionnaire: null,
    fileRevision: 0,
    composerDrafts: {},
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    sendPrompt: vi.fn(async (): Promise<string | null> => null),
    abort: vi.fn(async () => undefined),
    createNewSession: vi.fn(async () => "s2"),
    // Session-local model changes go through the runtime store action; the
    // default stub mirrors the real action's success path (apply model/thinking
    // to the store, keep the session id) without needing a Pi client.
    setModel: vi.fn(async (model: string, thinking?: string) => {
      useRuntimeStore.setState({ model, thinking: thinking ?? null });
      return SESSION_ID;
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});


it("reuses the composer across blank routes without delivering old dictation", async () => {
  type Result = { resultIndex: number; results: Array<{ isFinal: boolean; 0: { transcript: string } }> };
  let emitResult: (transcript: string) => void = () => { throw new Error("No recognition operation"); };
  const abortRecognition = vi.fn();
  vi.stubGlobal("SpeechRecognition", class {
    onresult?: (result: Result) => void;
    start() {
      emitResult = (transcript) => this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] });
    }
    abort = abortRecognition;
  });
  useRuntimeStore.setState({
    activeSessionId: null,
    connect: vi.fn(async (cwd: string) => {
      useRuntimeStore.setState({ cwd, activeSessionId: null });
    }),
  });
  const navigate = renderSwitchableLanding();
  const composer = textarea();
  const button = () => screen.findByRole("button", { name: /voice input|dictation|microphone/i });
  fireEvent.click(await button());
  const emitFromFirstDraft = emitResult;

  // A fresh history entry for the same blank route gets its own dictation owner.
  act(() => navigate(`/workspace/${CWD}`));
  expect(textarea()).toBe(composer);
  expect(abortRecognition).toHaveBeenCalledTimes(1);
  fireEvent.click(await button());
  const emitFromSecondDraft = emitResult;

  act(() => navigate("/workspace/other"));
  expect(textarea()).toBe(composer);
  expect(useRuntimeStore.getState().activeSessionId).toBeNull();
  expect(abortRecognition).toHaveBeenCalledTimes(2);
  fireEvent.change(composer, { target: { value: "Other workspace draft" } });
  act(() => {
    emitFromFirstDraft("same-workspace stale transcript");
    emitFromSecondDraft("cross-workspace stale transcript");
  });
  expect(composer).toHaveValue("Other workspace draft");

  fireEvent.click(await button());
  act(() => emitResult("current transcript"));
  expect(composer).toHaveValue("Other workspace draft current transcript");
});

describe("composer send-failure restore", () => {
  it("uses the compact conversation header height", async () => {
    await renderReady();
    expect(screen.getByRole("banner")).toHaveClass("conversation-header");
  });

  it("keeps the persisted title when a paged tail has no user block", async () => {
    useRuntimeStore.setState({
      sessions: [{ id: SESSION_ID, cwd: CWD, name: "Persisted experiment title" }],
      thread: { blocks: [agentBlock("agent-tail", "tail output")], index: { "agent-tail": 0 }, loaded: true },
    });
    await renderReady();

    expect(screen.getByRole("heading", { name: "Persisted experiment title" })).toBeInTheDocument();
  });

  it("uses compact bottom padding on the composer toolbar", async () => {
    await renderReady();
    const toolbar = screen.getByLabelText("Send message").parentElement?.parentElement;
    expect(toolbar).toHaveClass("px-3", "pb-2");
  });

  it("loads the configured model and sends from a workspace without an active session", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sessions: [], activeSessionId: null, model: "", sendPrompt });

    renderWorkspaceLanding();
    await screen.findByTestId("model-control");
    expect(screen.getByTestId("model-control")).toHaveAttribute("data-model", "prov/m1");

    act(() => { fireEvent.change(textarea(), { target: { value: "start a new conversation" } }); });
    fireEvent.click(sendButton());

    await waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("start a new conversation"));
  });

  it("restores the draft and workspace references when sendPrompt rejects", async () => {
    const sendPrompt = vi.fn(async (_message: string) => { throw new Error("network down"); });
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();

    act(() => {
      useUiStore.getState().addWorkspaceReference({ cwd: CWD, conversationKey: SESSION_ID, path: "data/a.csv", name: "a.csv", isDir: false });
      fireEvent.change(textarea(), { target: { value: "hello" } });
    });
    fireEvent.click(sendButton());

    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    // The reference block is injected into the sent message, not kept in the draft.
    expect(sendPrompt.mock.calls[0][0]).toContain("<workspace_references>");
    expect(sendPrompt.mock.calls[0][0]).toContain("hello");

    await waitFor(() => expect(textarea()).toHaveValue("hello"));
    expect(useUiStore.getState().workspaceReferences).toEqual([
      { cwd: CWD, conversationKey: SESSION_ID, path: "data/a.csv", name: "a.csv", isDir: false },
    ]);
  });

  it("does not overwrite a draft the user typed while the failing send was in flight", async () => {
    let rejectSend: (error: Error) => void = () => undefined;
    const pending = new Promise<void>((_resolve, reject) => { rejectSend = reject; });
    const sendPrompt = vi.fn((_message: string): Promise<string | null> => pending as unknown as Promise<string | null>);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();

    act(() => {
      useUiStore.getState().addWorkspaceReference({ cwd: CWD, conversationKey: SESSION_ID, path: "data/a.csv", name: "a.csv", isDir: false });
      fireEvent.change(textarea(), { target: { value: "first attempt" } });
    });
    fireEvent.click(sendButton());

    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(textarea()).toHaveValue("");
    expect(useUiStore.getState().workspaceReferences).toEqual([]);

    act(() => { fireEvent.change(textarea(), { target: { value: "typed while sending" } }); });
    await act(async () => {
      rejectSend(new Error("network down"));
      await pending.catch(() => undefined);
    });

    expect(useUiStore.getState().workspaceReferences).toEqual([]);
    expect(textarea()).toHaveValue("typed while sending");
  });
});

describe("conversation without workflow shortcuts", () => {
  it("shows the official logo and omits research shortcuts in a new conversation", async () => {
    renderWorkspaceLanding();
    await screen.findByTestId("model-control");

    expect(screen.getByRole("img", { name: "Pi Science" })).toHaveAttribute("src", "/favicon.png");
    for (const label of ["Research loop", "Optimize", "Compare approaches", "Evaluate results", "Reproduce experiment"]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
  });

  it("sends a natural-language research prompt without adding a workflow prefix", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    useUiStore.getState().addWorkspaceReference({ cwd: CWD, conversationKey: blankComposerDraftKey(CWD, "default"), path: "methods/results.csv", name: "results.csv", isDir: false });
    renderWorkspaceLanding();
    await screen.findByTestId("model-control");
    act(() => { fireEvent.change(textarea(), { target: { value: "Compare method A and method B" } }); });
    fireEvent.click(sendButton());

    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(sendPrompt.mock.calls[0][0]).toContain("Compare method A and method B");
    expect(sendPrompt.mock.calls[0][0]).toContain("methods/results.csv");
    expect(sendPrompt.mock.calls[0][0]).not.toContain("[Workflow:");
  });

  it("keeps the shortcuts hidden after a conversation has begun", async () => {
    useRuntimeStore.setState({
      thread: {
        blocks: [{ kind: "user", id: "u1", text: "Earlier analysis", timestamp: new Date().toISOString() }],
        index: { u1: 0 },
        loaded: true,
      },
    });

    await renderReady();

    expect(screen.queryByRole("button", { name: "Optimize" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reproduce experiment" })).toBeNull();
  });

  it("still sends explicitly typed auto-research skill commands", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    renderWorkspaceLanding();
    await screen.findByTestId("model-control");
    act(() => { fireEvent.change(textarea(), { target: { value: "/skill:auto-research Minimize model latency" } }); });
    fireEvent.click(sendButton());

    await waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("/skill:auto-research Minimize model latency"));
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("research-loop"))).toBe(false);
  });
});


describe("IME composition Enter guard", () => {
  it("suppresses Enter during composition and sends only after compositionend settles", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();
    act(() => { fireEvent.change(textarea(), { target: { value: "你好" } }); });
    const input = textarea();

    // 1. Browser-reported composition (nativeEvent.isComposing).
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(sendPrompt).not.toHaveBeenCalled();

    // 2. Our own composingRef, for browsers that do not set isComposing.
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sendPrompt).not.toHaveBeenCalled();

    // 3. compositionend clears the ref on a setTimeout(0), so the Enter that
    //    the IME emits in the same tick is still suppressed.
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(sendPrompt).not.toHaveBeenCalled();

    // 4. After that timeout, Enter sends.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(sendPrompt.mock.calls[0][0]).toBe("你好");
  });

  it("does not send on Shift+Enter", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();
    act(() => { fireEvent.change(textarea(), { target: { value: "multi" } }); });

    fireEvent.keyDown(textarea(), { key: "Enter", shiftKey: true });
    expect(sendPrompt).not.toHaveBeenCalled();
  });
});


describe("turn-completion effects", () => {
  it("does not auto-open the inspector or set suggestions for replayed history", async () => {
    const openInspector = vi.fn();
    useUiStore.setState({ openInspector });
    useRuntimeStore.setState({
      thread: {
        blocks: [agentBlock("a1", "Saved outputs/plot.png\n<!--suggest: try again | plot residuals-->")],
        index: { a1: 0 },
        loaded: true,
      },
    });

    await renderReady();
    // `working` never flips for history replay, so the effect returns early.
    expect(openInspector).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Suggested follow-ups")).toBeNull();
  });

  it("opens the inspector once per completed turn and never re-fires for the same block", async () => {
    const openInspector = vi.fn();
    useUiStore.setState({ openInspector });
    await renderReady();

    act(() => { useRuntimeStore.setState({ working: true }); });
    expect(openInspector).not.toHaveBeenCalled();

    act(() => {
      useRuntimeStore.setState({
        working: false,
        thread: {
          blocks: [
            agentBlock("a1", "Saved outputs/plot.png\n<!--suggest: plot residuals-->"),
            publishedArtifactBlock("outputs/plot.png"),
          ],
          index: { a1: 0, "artifact-outputs/plot.png": 1 },
          loaded: true,
        },
      });
    });

    await waitFor(() => expect(openInspector).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(openInspector.mock.calls[0][0])).toContain("outputs/plot.png");
    expect(screen.getByLabelText("Suggested follow-ups")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "plot residuals" })).toBeInTheDocument();

    // A second turn that produces no new agent block must not re-open it.
    act(() => { useRuntimeStore.setState({ working: true }); });
    expect(screen.queryByLabelText("Suggested follow-ups")).toBeNull();
    act(() => { useRuntimeStore.setState({ working: false }); });
    await waitFor(() => expect(openInspector).toHaveBeenCalledTimes(1));
  });

  it("fills the composer draft with a clicked suggestion instead of sending it", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();

    act(() => { useRuntimeStore.setState({ working: true }); });
    act(() => {
      useRuntimeStore.setState({
        working: false,
        thread: {
          blocks: [agentBlock("a1", "Saved outputs/plot.png\n<!--suggest: plot residuals-->")],
          index: { a1: 0 },
          loaded: true,
        },
      });
    });

    const suggestion = await screen.findByRole("button", { name: "plot residuals" });
    fireEvent.click(suggestion);

    // Draft filled, nothing dispatched.
    await waitFor(() => expect(textarea()).toHaveValue("plot residuals"));
    expect(sendPrompt).not.toHaveBeenCalled();
    // Composer textarea gains focus after picking a suggestion.
    expect(document.activeElement).toBe(textarea());
    // Chips disappear after picking one.
    expect(screen.queryByLabelText("Suggested follow-ups")).toBeNull();
  });

  it("renders suggestions directly after the agent message and clears them when the conversation continues", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();

    act(() => { useRuntimeStore.setState({ working: true }); });
    act(() => {
      useRuntimeStore.setState({
        working: false,
        thread: {
          blocks: [agentBlock("a1", "Answer body.\n<!--suggest: Continue analysis-->")],
          index: { a1: 0 },
          loaded: true,
        },
      });
    });

    const chips = await screen.findByLabelText("Suggested follow-ups");
    expect(chips.previousElementSibling).not.toBeNull();
    expect(chips.parentElement?.textContent).toContain("Answer body.");

    act(() => { fireEvent.change(textarea(), { target: { value: "My next question" } }); });
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(screen.queryByLabelText("Suggested follow-ups")).toBeNull();
  });

  it("renders generated-file cards before suggestions beneath the agent message", async () => {
    await renderReady();

    act(() => { useRuntimeStore.setState({ working: true }); });
    act(() => {
      useRuntimeStore.setState({
        working: false,
        thread: {
          blocks: [
            agentBlock("a1", "Created a plot.\n<!--suggest: Analyze the plot-->"),
            turnArtifactSummaryBlock("a1", "outputs/plot.png"),
          ],
          index: { a1: 0, "turn-artifacts-a1": 1 },
          loaded: true,
        },
      });
    });

    const generatedFiles = await screen.findByLabelText(/generated/i);
    const suggestions = await screen.findByLabelText("Suggested follow-ups");
    expect(generatedFiles.compareDocumentPosition(suggestions) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });
});


describe("Composer interaction dock", () => {
  it.each([false, true])("renders a single stable form outside Virtuoso (messages: %s)", async (messages) => {
    if (messages) useRuntimeStore.setState({ thread: { blocks: [userBlock("u1", "Earlier question")], index: { u1: 0 }, loaded: true } });
    await renderReady();
    const interaction: PendingInteraction = { requestId: "request", method: "input", title: "Questionnaire", questionnaire: true, toolCallId: "tool" };
    const questionnaire: PendingQuestionnaire = { toolCallId: "tool", questions: [{ question: "Which mode?", header: "Mode", multiSelect: false, options: [{ label: "Fast", description: "Run quickly." }] }] };
    const input = textarea();
    fireEvent.change(input, { target: { value: "Keep my chat draft" } });
    act(() => { useRuntimeStore.setState({ pendingInteraction: interaction, pendingQuestionnaire: questionnaire }); });
    const form = await screen.findByRole("region", { name: "Which mode?" });
    expect(screen.getAllByRole("region", { name: "Which mode?" })).toHaveLength(1);
    expect(input).not.toBeVisible();
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue("Keep my chat draft");
    expect(screen.queryByRole("button", { name: "Send message" })).not.toBeInTheDocument();
    expect((virtuosoProps.at(-1) as { components?: { Footer?: unknown } } | undefined)?.components?.Footer).toBeUndefined();
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    act(() => { useRuntimeStore.setState({ working: true, pendingQuestionnaire: { ...questionnaire, questions: [...questionnaire.questions] } }); });
    expect(form).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Fast" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    expect(input).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Continue answering/ }));
    act(() => { useRuntimeStore.setState({ pendingInteraction: null }); });
    expect(input).not.toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Preparing the question");
    act(() => { useRuntimeStore.setState({ pendingQuestionnaire: null }); });
    expect(screen.queryByRole("region", { name: "Which mode?" })).not.toBeInTheDocument();
    expect(input).toBeVisible();
    expect(input).toHaveValue("Keep my chat draft");
    expect(input).toHaveFocus();
  });

  it.each(["editor", "button"])("preserves another visible %s's focus when the question finishes", async (kind) => {
    await renderReady();
    const interaction: PendingInteraction = { requestId: "focus-request", method: "input", title: "Questionnaire", questionnaire: true, toolCallId: "focus-tool" };
    const questionnaire: PendingQuestionnaire = { toolCallId: "focus-tool", questions: [{ question: "Which mode?", header: "Mode", multiSelect: false, options: [{ label: "Fast", description: "Run quickly." }] }] };
    act(() => { useRuntimeStore.setState({ pendingInteraction: interaction, pendingQuestionnaire: questionnaire }); });
    await screen.findByRole("region", { name: "Which mode?" });
    render(kind === "editor" ? <div role="textbox" aria-label="File editor" contentEditable suppressContentEditableWarning /> : <button type="button">Open files</button>);
    const other = kind === "editor" ? screen.getByRole("textbox", { name: "File editor" }) : screen.getByRole("button", { name: "Open files" });
    other.focus();
    act(() => { useRuntimeStore.setState({ pendingInteraction: null, pendingQuestionnaire: null }); });
    expect(other).toHaveFocus();
    expect(textarea()).toBeVisible();
  });
});

describe("model change optimistic rollback", () => {
  it("rolls back both model and thinking when the session selection save fails", async () => {
    let rejectSave: (error: Error) => void = () => undefined;
    const savePending = new Promise<Response>((_resolve, reject) => { rejectSave = reject; });
    overrides.push((url, init) => (
      (init.method || "GET").toUpperCase() === "PUT" && url.includes("/model-selection?") ? savePending : null
    ));
    await renderReady();

    const control = screen.getByTestId("model-control");
    expect(control).toHaveAttribute("data-model", "prov/m1");
    expect(control).toHaveAttribute("data-thinking", "high");

    fireEvent.click(screen.getByRole("button", { name: "pick prov/m2" }));

    // Optimistic: model switches immediately and thinking is clamped to what m2 supports.
    await waitFor(() => expect(screen.getByTestId("model-control")).toHaveAttribute("data-model", "prov/m2"));
    expect(screen.getByTestId("model-control")).toHaveAttribute("data-thinking", "medium");

    await act(async () => {
      rejectSave(new Error("settings unavailable"));
      await savePending.catch(() => undefined);
    });

    await waitFor(() => expect(screen.getByTestId("model-control")).toHaveAttribute("data-model", "prov/m1"));
    expect(screen.getByTestId("model-control")).toHaveAttribute("data-thinking", "high");
    expect(screen.getByText("settings unavailable").closest("[role=alert]")).toBeInTheDocument();
  });

  it("rolls back a failed thinking-level change", async () => {
    overrides.push((url, init) => (
      (init.method || "GET").toUpperCase() === "PUT" && url.includes("/model-selection?")
        ? Promise.resolve(jsonResponse({ error: "thinking rejected" }, 500))
        : null
    ));
    await renderReady();

    fireEvent.click(screen.getByRole("button", { name: "pick thinking low" }));

    await waitFor(() => expect(screen.getByText("thinking rejected").closest("[role=alert]")).toBeInTheDocument());
    expect(screen.getByTestId("model-control")).toHaveAttribute("data-thinking", "high");
    expect(screen.getByTestId("model-control")).toHaveAttribute("data-model", "prov/m1");
  });
});


describe("slash-command dispatcher", () => {
  it("keeps the slash draft when Escape closes the command menu", async () => {
    await renderReady();
    act(() => { fireEvent.change(textarea(), { target: { value: "/" } }); });

    expect(screen.getByRole("listbox")).toBeInTheDocument();
    // Escape is handled on the textarea, not on window: the composer must not eat keys that
    // belong to another surface, such as the settings dialog.
    fireEvent.keyDown(textarea(), { key: "Escape" });

    expect(textarea()).toHaveValue("/");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("keeps the composer draft in its own conversation", async () => {
    const original = await renderReady();
    fireEvent.change(textarea(), { target: { value: "/skill:review" } });
    original.unmount();

    const other = renderPage("", "s2");
    expect(textarea()).toHaveValue("");
    other.unmount();

    await renderReady();
    expect(textarea()).toHaveValue("/skill:review");
  });

  it("discovers skills on a cold new conversation and preserves its draft", async () => {
    const create = vi.fn(async () => "unexpected-session");
    overrides.push((url) => url.includes("/api/composer/commands?")
      ? Promise.resolve(jsonResponse({ commands: [{ name: "skill:review", description: "Review files", source: "skill" }] }))
      : null);
    useRuntimeStore.setState({ activeSessionId: null, createNewSession: create });
    renderWorkspaceLanding();
    expect(create).not.toHaveBeenCalled();
    act(() => { fireEvent.change(textarea(), { target: { value: "/skill:rev" } }); });
    await waitFor(() => expect(screen.getByRole("listbox")).toHaveTextContent("/skill:review"));
    expect(textarea()).toHaveValue("/skill:rev");
    fireEvent.keyDown(textarea(), { key: "Tab" });
    await waitFor(() => expect(textarea()).toHaveValue("/skill:review"));
    expect(create).not.toHaveBeenCalled();
  });

  it("/compact posts to the compact endpoint and reports it without sending a prompt", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();
    act(() => { fireEvent.change(textarea(), { target: { value: "/compact" } }); });

    fireEvent.click(sendButton());

    await waitFor(() => expect(screen.getByText("Session compacted")).toBeInTheDocument());
    const compactCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/compact"));
    expect(compactCall).toBeDefined();
    if (!compactCall) throw new Error("compact request was not sent");
    expect(String(compactCall[0])).toBe(`/api/sessions/${SESSION_ID}/compact?cwd=${CWD}`);
    expect((compactCall[1] as RequestInit).method).toBe("POST");
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("");
  });

  it("/export opens the selected session format without sending a prompt", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await renderReady();
    act(() => { fireEvent.change(textarea(), { target: { value: "/export jsonl" } }); });

    fireEvent.click(sendButton());

    await waitFor(() => expect(open).toHaveBeenCalledWith(
      `/api/sessions/${SESSION_ID}/export?cwd=${CWD}&format=jsonl`,
      "_blank",
      "noopener,noreferrer",
    ));
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(textarea()).toHaveValue("");
    open.mockRestore();
  });

  it("an unknown slash command falls through to a normal send", async () => {
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ sendPrompt });
    await renderReady();
    act(() => { fireEvent.change(textarea(), { target: { value: "/xyz do a thing" } }); });

    fireEvent.click(sendButton());

    await waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(sendPrompt.mock.calls[0][0]).toBe("/xyz do a thing");
    expect(textarea()).toHaveValue("");
  });
});

describe("conversation nav rail and scroll-to-latest", () => {
  function threadWith(blocks: ThreadBlock[]) {
    const index: Record<string, number> = {};
    blocks.forEach((block, i) => { index[block.id] = i; });
    useRuntimeStore.setState({ thread: { blocks, index, loaded: true } });
  }

  function scroller(): HTMLElement {
    const element = document.querySelector("[class*='overflow-y-auto']");
    if (!element) throw new Error("thread scroller not mounted");
    return element as HTMLElement;
  }

  it("keeps the conversation centred when the vertical scrollbar occupies space", async () => {
    threadWith([userBlock("u1", "Question"), agentBlock("a1", "Reply")]);
    await renderReady();
    expect(scroller()).toHaveClass("conversation-scroller", "overflow-y-auto");
  });

  it("shows one summary entry per user query once there are at least two", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
      userBlock("u2", "Second question about data"),
      agentBlock("a2", "second reply"),
    ]);
    await renderReady();
    const nav = screen.getByRole("navigation", { name: "Conversation" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "First question about models" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Second question about data" })).toBeInTheDocument();
  });

  it("loads indexed older user messages through sequential history pages", async () => {
    threadWith([
      userBlock("u-latest", "Latest question"),
      agentBlock("a-latest", "latest reply"),
    ]);
    useRuntimeStore.setState({ historyCursor: "cursor-latest", historyHasMore: true, historyLoading: false });
    overrides.push((url) => {
      if (url.startsWith("/api/sessions/s1/messages/index")) {
        return Promise.resolve(jsonResponse({
          messages: [
            { id: "u-old", text: "Old question", before: "cursor-old" },
            { id: "u-latest", text: "Latest question", before: "cursor-latest" },
          ],
          snapshot_version: "1:1",
        }));
      }
      if (url.includes("/api/sessions/s1/messages?") && url.includes("before=cursor-latest")) {
        return Promise.resolve(jsonResponse({
          messages: [
            { id: "u-middle", role: "user", content: [{ type: "text", text: "Middle question" }] },
            { id: "a-middle", role: "assistant", content: [{ type: "text", text: "middle reply" }] },
          ],
          next_cursor: "cursor-old",
          has_more: true,
          snapshot_version: "2:2",
        }));
      }
      if (url.includes("/api/sessions/s1/messages?") && url.includes("before=cursor-old")) {
        return Promise.resolve(jsonResponse({
          messages: [
            { id: "u-old", role: "user", content: [{ type: "text", text: "Old question" }] },
            { id: "a-old", role: "assistant", content: [{ type: "text", text: "old reply" }] },
          ],
          next_cursor: null,
          has_more: false,
          snapshot_version: "3:3",
        }));
      }
      return null;
    });

    await renderReady();
    expect(await screen.findByRole("button", { name: "Old question" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Old question" }));

    await waitFor(() => expect(document.getElementById("user-msg-u-old")).toBeInTheDocument());
    const historyCalls = fetchMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes("/api/sessions/s1/messages?"));
    expect(historyCalls).toEqual([
      "/api/sessions/s1/messages?cwd=proj&before=cursor-latest",
      "/api/sessions/s1/messages?cwd=proj&before=cursor-old",
    ]);
    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual([
      "u-old", "a-old", "u-middle", "a-middle", "u-latest", "a-latest",
    ]);
    await waitFor(() => expect(virtuosoProps.at(-1)?.firstItemIndex).toBe(99_998));
  });

  it("jumps to the selected user message on click", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
      userBlock("u2", "Second question about data"),
      agentBlock("a2", "second reply"),
    ]);
    await renderReady();
    fireEvent.click(screen.getByRole("button", { name: "Second question about data" }));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith(
      expect.objectContaining({ block: "start" }),
    );
  });

  it("does not follow the stream to the bottom after a rail jump", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
      userBlock("u2", "Second question about data"),
      agentBlock("a2", "second reply"),
    ]);
    await renderReady();
    const scrollerEl = scroller();
    Object.defineProperty(scrollerEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scrollerEl, "clientHeight", { value: 600, configurable: true });
    scrollerEl.scrollTop = 500;
    fireEvent.click(screen.getByRole("button", { name: "Second question about data" }));
    // A streamed block arrives: the follow-output effect must not yank the
    // viewport back to the bottom because the user is inspecting history.
    act(() => {
      useRuntimeStore.setState((state) => ({
        thread: { ...state.thread, blocks: [...state.thread.blocks, agentBlock("a3", "streamed reply")] },
      }));
    });
    expect(scrollerEl.scrollTop).toBe(500);
  });

  it("resumes following the stream after the arrow is clicked", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
    ]);
    await renderReady();
    const scrollerEl = scroller();
    Object.defineProperty(scrollerEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scrollerEl, "clientHeight", { value: 600, configurable: true });
    scrollerEl.scrollTop = 500;
    fireEvent.wheel(scrollerEl, { deltaY: -120 });
    fireEvent.scroll(scrollerEl);
    fireEvent.click(await screen.findByLabelText("Back to latest"));
    // followOutputRef is true again: the next streamed block pins to the bottom.
    act(() => {
      useRuntimeStore.setState((state) => ({
        thread: { ...state.thread, blocks: [...state.thread.blocks, agentBlock("a2", "streamed reply")] },
      }));
    });
    expect((virtuosoProps.at(-1)!.followOutput as () => string | false)()).toBe("auto");
  });

  it("shows the back-to-latest arrow after scrolling up and hides it near the bottom", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
    ]);
    await renderReady();
    const scrollerEl = scroller();
    Object.defineProperty(scrollerEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scrollerEl, "clientHeight", { value: 600, configurable: true });
    scrollerEl.scrollTop = 500;
    fireEvent.wheel(scrollerEl, { deltaY: -120 });
    fireEvent.scroll(scrollerEl);
    const arrow = await screen.findByLabelText("Back to latest");
    expect(arrow).toBeInTheDocument();
    scrollerEl.scrollTop = 1380;
    fireEvent.wheel(scrollerEl, { deltaY: 120 });
    fireEvent.scroll(scrollerEl);
    await waitFor(() => expect(screen.queryByLabelText("Back to latest")).toBeNull());
  });

  it("scrolls back to the bottom when the arrow is clicked", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
    ]);
    await renderReady();
    const scrollerEl = scroller();
    Object.defineProperty(scrollerEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scrollerEl, "clientHeight", { value: 600, configurable: true });
    scrollerEl.scrollTop = 500;
    fireEvent.wheel(scrollerEl, { deltaY: -120 });
    fireEvent.scroll(scrollerEl);
    fireEvent.click(await screen.findByLabelText("Back to latest"));
    expect((virtuosoProps.at(-1)!.followOutput as () => string | false)()).toBe("auto");
    expect(screen.queryByLabelText("Back to latest")).not.toBeInTheDocument();
  });

  it("shows the rail for a single user message", async () => {
    threadWith([userBlock("u1", "Only one question"), agentBlock("a1", "reply")]);
    await renderReady();
    expect(screen.getByRole("navigation", { name: "Conversation" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Only one question" })).toHaveLength(1);
  });

  it("falls back to the attachment label for reference-only messages and truncates long ones", async () => {
    const longText = "x".repeat(200);
    threadWith([
      userBlock("u1", "<workspace_references>\n- file: \"/tmp/a.py\"\n</workspace_references>"),
      agentBlock("a1", "reply"),
      userBlock("u2", longText),
      agentBlock("a2", "reply"),
    ]);
    await renderReady();
    const attachment = screen.getByRole("button", { name: "Attachment" });
    expect(attachment).toBeInTheDocument();
    const longEntry = screen.getByRole("button", { name: longText.slice(0, 120) });
    expect(longEntry).toHaveAttribute("title", longText);
  });

  it("hides the rail when there are no user messages", async () => {
    threadWith([agentBlock("a1", "reply")]);
    await renderReady();
    expect(screen.queryByRole("navigation", { name: "Conversation" })).toBeNull();
  });

  it("highlights the rail entry for the user message in the viewport", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
      userBlock("u2", "Second question about data"),
      agentBlock("a2", "second reply"),
    ]);
    await renderReady();
    // jsdom reports zero scroll geometry, which would make the IO callback take
    // the near-bottom branch; give the scroller real heights first.
    const scrollerEl = scroller();
    Object.defineProperty(scrollerEl, "scrollHeight", { value: 2000, configurable: true });
    Object.defineProperty(scrollerEl, "clientHeight", { value: 600, configurable: true });
    const io = IOStub.instances[IOStub.instances.length - 1];
    const target1 = document.getElementById("user-msg-u1");
    const target2 = document.getElementById("user-msg-u2");
    if (!target1 || !target2) throw new Error("user message anchors not rendered");
    act(() => {
      io.cb([
        { target: target1, isIntersecting: true, intersectionRatio: 0.9 } as unknown as IntersectionObserverEntry,
        { target: target2, isIntersecting: false, intersectionRatio: 0 } as unknown as IntersectionObserverEntry,
      ], io as unknown as IntersectionObserver);
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "First question about models" })).toHaveAttribute("aria-current", "true"),
    );
    expect(screen.getByRole("button", { name: "Second question about data" })).not.toHaveAttribute("aria-current");
  });

  it("grows the rail when a new user message streams in", async () => {
    threadWith([
      userBlock("u1", "First question about models"),
      agentBlock("a1", "first reply"),
      userBlock("u2", "Second question about data"),
      agentBlock("a2", "second reply"),
    ]);
    await renderReady();
    act(() => {
      threadWith([
        userBlock("u1", "First question about models"),
        agentBlock("a1", "first reply"),
        userBlock("u2", "Second question about data"),
        agentBlock("a2", "second reply"),
        userBlock("u3", "Third question about results"),
        agentBlock("a3", "third reply"),
      ]);
    });
    expect(await screen.findByRole("button", { name: "Third question about results" })).toBeInTheDocument();
  });
});

describe("header settings entry", () => {
  it("does not render a settings button in the header", async () => {
    useUiStore.setState({ settingsOpen: false });
    await renderReady();
    expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("opens session history from the conversation header", async () => {
    await renderReady();
    const button = screen.getByRole("button", { name: /executions? in this session/ });
    fireEvent.click(button);
    expect(await screen.findByText("Execution ledger")).toBeInTheDocument();
    expect(screen.queryByLabelText("Send message")).not.toBeInTheDocument();
  });

  it("still opens the execution ledger from the view query parameter", async () => {
    renderPage("?view=runs");
    expect(await screen.findByText("Execution ledger")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /executions? in this session/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Send message")).not.toBeInTheDocument();
  });
});

describe("scroll and nav behavior (docs/markdown.md §3.16 a/b/d)", () => {
  it("positions and highlights an execution target from the URL", async () => {
    useRuntimeStore.setState({
      thread: { blocks: [userBlock("u1", "Run a command"), toolBlock("call-1")], index: { u1: 0, "tool-call-1": 1 }, loaded: true },
    });

    renderPage("?focus=tool-call-1");

    const target = await waitFor(() => {
      const element = document.getElementById("thread-block-tool-call-1");
      expect(element).not.toBeNull();
      expect(element).toHaveClass("execution-focus-highlight");
      return element!;
    });
    expect(target.scrollIntoView).toHaveBeenCalled();
  });

  it("keeps Virtuoso following while a new turn is measured", async () => {
    useRuntimeStore.setState({
      thread: { blocks: [userBlock("u1", "First question"), agentBlock("a1", "first reply")], index: { u1: 0, a1: 1 }, loaded: true },
    });
    await renderReady();
    const scroller = document.querySelector(".virtuoso-scroller") ?? document.querySelector(".overflow-y-auto");
    expect(scroller).not.toBeNull();
    Object.defineProperty(scroller!, "scrollHeight", { value: 4000, configurable: true });
    (scroller as HTMLElement).scrollTop = 0;
    act(() => { useRuntimeStore.setState({ working: true }); });
    expect((virtuosoProps.at(-1)!.followOutput as (atBottom: boolean) => string | false)(false)).toBe("auto");
    expect(virtuosoProps.at(-1)!.totalListHeightChanged).toEqual(expect.any(Function));
  });

  it("does not snap when the user is reading history (followOutputRef false)", async () => {
    useRuntimeStore.setState({
      thread: { blocks: [userBlock("u1", "First question"), agentBlock("a1", "first reply")], index: { u1: 0, a1: 1 }, loaded: true },
    });
    await renderReady();
    const scroller = (document.querySelector(".virtuoso-scroller") ?? document.querySelector(".overflow-y-auto")) as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { value: 4000, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 100, configurable: true });
    scroller.scrollTop = 3000;
    fireEvent.wheel(scroller, { deltaY: -120 });
    fireEvent.scroll(scroller); // Explicit user intent pauses follow output.
    act(() => { useRuntimeStore.setState({ working: true }); });
    expect(scroller.scrollTop).toBe(3000);
  });

  it("does not render suggestion chips in the composer seat", async () => {
    await renderReady();
    act(() => { useRuntimeStore.setState({ working: true }); });
    act(() => {
      useRuntimeStore.setState({
        working: false,
        thread: {
          blocks: [agentBlock("a1", "Saved outputs/plot.png\n<!--suggest: plot residuals-->")],
          index: { a1: 0 },
          loaded: true,
        },
      });
    });
    const chips = await screen.findByLabelText("Suggested follow-ups");
    expect(chips.closest(".px-8.shrink-0")).toBeNull();
  });

  it("nav click scrolls the target into view via the fast path", async () => {
    useRuntimeStore.setState({
      thread: {
        blocks: [userBlock("u1", "First question"), agentBlock("a1", "first reply")],
        index: { u1: 0, a1: 1 },
        loaded: true,
      },
    });
    await renderReady();
    const scrollIntoViewSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      fireEvent.click(await screen.findByRole("button", { name: "First question" }));
      expect(scrollIntoViewSpy).toHaveBeenCalled();
      const targetCall = scrollIntoViewSpy.mock.calls.find(
        (_args, index) => (scrollIntoViewSpy.mock.instances[index] as HTMLElement | null)?.id === "user-msg-u1",
      );
      expect(targetCall).toBeDefined();
      expect(targetCall![0]).toMatchObject({ behavior: "auto", block: "start" });
    } finally {
      scrollIntoViewSpy.mockRestore();
    }
  });

  it("falls back to group scroll when the fast path lands off-target", async () => {
    useRuntimeStore.setState({
      thread: {
        blocks: [userBlock("u1", "First question"), agentBlock("a1", "first reply")],
        index: { u1: 0, a1: 1 },
        loaded: true,
      },
    });
    await renderReady();
    const target = document.getElementById("user-msg-u1");
    expect(target).not.toBeNull();
    // Make the fast-path offset check reject: target sits far below the viewport.
    const fakeRect = {
      top: 1200, bottom: 1300, left: 0, right: 0, x: 0, y: 1200, width: 100, height: 100,
      toJSON: () => ({}),
    } as DOMRect;
    const originalRect = target!.getBoundingClientRect.bind(target!);
    target!.getBoundingClientRect = () => fakeRect;
    const scrollIntoViewSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      fireEvent.click(await screen.findByRole("button", { name: "First question" }));
      // Fast path rejected → Virtuoso scrollToIndex path schedules re-scrolls.
      await waitFor(() => {
        const targetCalls = scrollIntoViewSpy.mock.calls.filter(
          (_args, index) => (scrollIntoViewSpy.mock.instances[index] as HTMLElement | null)?.id === "user-msg-u1",
        );
        expect(targetCalls.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 2000 });
    } finally {
      scrollIntoViewSpy.mockRestore();
      target!.getBoundingClientRect = originalRect;
    }
  });

  it("cancels pending nav-correction timers on unmount", async () => {
    useRuntimeStore.setState({
      thread: {
        blocks: [userBlock("u1", "First question"), agentBlock("a1", "first reply")],
        index: { u1: 0, a1: 1 },
        loaded: true,
      },
    });
    const view = await renderReady();
    const target = document.getElementById("user-msg-u1");
    expect(target).not.toBeNull();
    // Force the fast-path offset check to reject so the group-scroll branch
    // schedules its 120/350ms correction timers before we unmount.
    const fakeRect = {
      top: 1200, bottom: 1300, left: 0, right: 0, x: 0, y: 1200, width: 100, height: 100,
      toJSON: () => ({}),
    } as DOMRect;
    const originalRect = target!.getBoundingClientRect.bind(target!);
    target!.getBoundingClientRect = () => fakeRect;
    const scrollIntoViewSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    try {
      fireEvent.click(await screen.findByRole("button", { name: "First question" }));
      view.unmount();
      const callsAtUnmount = scrollIntoViewSpy.mock.calls.length;
      // Longer than both correction delays: stale callbacks must have been
      // cancelled by the unmount cleanup, not fired afterwards.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(scrollIntoViewSpy.mock.calls.length).toBe(callsAtUnmount);
    } finally {
      scrollIntoViewSpy.mockRestore();
      target!.getBoundingClientRect = originalRect;
    }
  });
});

describe("defensive thread shape and copy actions (docs/pr30markdown.md 3.4/3.5/3.6)", () => {
  function toolBlock(id: string, tool: string): ThreadBlock {
    return { kind: "tool", id, callId: `${id}-call`, tool, status: "done", output: "tool output" };
  }

  beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
  });

  it("renders the welcome composer without crashing when thread blocks are malformed", async () => {
    useRuntimeStore.setState({
      thread: { blocks: "garbage" as unknown as ThreadBlock[], index: {}, loaded: true },
    });
    await renderReady();
    expect(screen.getByRole("heading", { name: "What are you researching today?" })).toBeInTheDocument();
    expect(screen.getByLabelText("Send message")).toBeInTheDocument();
  });

  it("shows the copy action only on the final assistant answer", async () => {
    useRuntimeStore.setState({
      thread: {
        blocks: [
          userBlock("u1", "do the thing"),
          agentBlock("a1", "Let me check that for you."),
          toolBlock("t1", "read"),
          agentBlock("a2", "Here is the final answer."),
        ],
        index: { u1: 0, a1: 1, t1: 2, a2: 3 },
        loaded: true,
      },
    });
    await renderReady();

    // One copy button on the user message, one on the final assistant block —
    // the assistant narration before the tool call must not show one.
    const copyButtons = screen.getAllByRole("button", { name: "Copy" });
    expect(copyButtons).toHaveLength(2);
    const userMessage = document.getElementById("user-msg-u1")!;
    const agentCopy = copyButtons.find((button) => !userMessage.contains(button));
    expect(agentCopy).toBeDefined();

    fireEvent.click(agentCopy!);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("Here is the final answer.");
  });

  it("hides the copy action when the turn ends on a tool call with no final assistant answer", async () => {
    useRuntimeStore.setState({
      thread: {
        blocks: [
          userBlock("u1", "do the thing"),
          agentBlock("a1", "Working on it."),
          toolBlock("t1", "read"),
        ],
        index: { u1: 0, a1: 1, t1: 2 },
        loaded: true,
      },
    });
    await renderReady();

    const copyButtons = screen.getAllByRole("button", { name: "Copy" });
    expect(copyButtons).toHaveLength(1);
  });
});

describe("session stats line", () => {
  it("mounts below the composer and renders the whole-session cumulative stats", async () => {
    useRuntimeStore.setState({
      thread: { blocks: [userBlock("u1", "hello")], index: { u1: 0 }, loaded: true },
    });
    await renderReady();
    const line = await screen.findByLabelText("Session stats");
    expect(line.textContent).toContain("2 turns");
    // Tool timing is rendered as a duration (DeepSeek-aligned format), not a count.
    expect(line.textContent).toContain("Tool call 1.0s");
    expect(line.textContent).toContain("500"); // output tokens
  });

  it("hides the stats line for a brand-new session with no turns", async () => {
    overrides.push((url) => url.startsWith("/api/sessions/s1/stats")
      ? Promise.resolve(jsonResponse({ ok: true, stats: {
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      } }))
      : null);
    useRuntimeStore.setState({ sessionStats: null });
    await renderReady();
    expect(screen.queryByLabelText("Session stats")).toBeNull();
  });
});

/* Route-level completion lifecycle: the candidate menu is fed by the runtime's command catalogue,
 * and the runtime is only initialized for a workspace that can actually accept a prompt. These
 * cases pin which model states may start that discovery, what survives the session it creates,
 * that a discovered prompt command only ever rewrites the draft, and that a session switch cannot
 * leak the previous session's catalogue into the menu. */

/** A response the test settles by hand, so a switch can happen while it is in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const SKILL_COMMAND = { name: "skill:review", description: "Review files", source: "skill", group: "skill" };
const PROMPT_COMMAND = { name: "summarize", description: "Summarize text", source: "prompt", group: "utility" };

/** Answer every workspace command catalogue request with this catalogue. */
function stubCommands(...commands: Array<Record<string, unknown>>) {
  overrides.push((url) => (url.includes("/api/composer/commands?") || /\/api\/sessions\/[^/]+\/commands\?/.test(url)
    ? Promise.resolve(jsonResponse({ commands }))
    : null));
}

async function typeDraft(value: string) {
  fireEvent.change(textarea(), { target: { value } });
}

/** Attach one file through the composer's picker and wait for its chip. */
async function attachFile(name: string) {
  overrides.push((url) => (url.startsWith("/api/files/upload") ? Promise.resolve(jsonResponse({ ok: true })) : null));
  const picker = document.querySelector("input[type='file']") as HTMLInputElement;
  fireEvent.change(picker, { target: { files: [new File(["id"], name, { type: "text/csv" })] } });
  await waitFor(() => expect(screen.getByText(name)).toBeInTheDocument());
}

/** The built-in half of the catalogue is available in every model state. */
function expectBuiltinMenu() {
  const menu = screen.getByRole("listbox");
  expect(within(menu).getByText("/compact")).toBeInTheDocument();
  expect(within(menu).getByText("/export")).toBeInTheDocument();
}

describe("route-level completion lifecycle", () => {
  describe("slash discovery waits for a usable model (AC-20)", () => {
    /** A cold workspace landing route where the config answers `config`, with the runtime store
     *  patched before mount (useModelConfig reads the store on its first effect pass). */
    function renderColdLanding(selection: { model: string; thinking?: string }) {
      overrides.push((url) => {
        if (url.startsWith("/api/model-selection/catalog")) {
          return Promise.resolve(jsonResponse({ ok: true, available_models: MODELS }));
        }
        if (url.startsWith("/api/model-selection/default")) {
          return Promise.resolve(jsonResponse({ scope: "default", selection: { thinking: "high", ...selection } }));
        }
        return null;
      });
      // createNewSession is the page's only path to a session-create request, so the stubbed
      // runtime action counts those requests exactly.
      const create = vi.fn(async (): Promise<string> => "s2");
      useRuntimeStore.setState({ sessions: [], activeSessionId: null, model: selection.model, createNewSession: create });
      renderWorkspaceLanding();
      return create;
    }

    it("does not create a session for a slash draft when no model is configured", async () => {
      const create = renderColdLanding({ model: "", thinking: "high" });
      const control = await screen.findByTestId("model-control");
      expect(control).toHaveAttribute("data-model", "");

      await typeDraft("/");

      expectBuiltinMenu();
      expect(sendButton()).toBeDisabled();
      expect(create).not.toHaveBeenCalled();
    });

    it("does not create a session for a slash draft when the configured model is unavailable", async () => {
      const create = renderColdLanding({ model: "prov/m9", thinking: "high" });
      const control = await screen.findByTestId("model-control");
      await waitFor(() => expect(control).toHaveAttribute("data-needs-model-switch", "true"));
      expect(control).toHaveAttribute("data-model", "");

      await typeDraft("/");

      expectBuiltinMenu();
      expect(sendButton()).toBeDisabled();
      expect(create).not.toHaveBeenCalled();
    });

    it("keeps a new-conversation model choice as a draft without saving the default", async () => {
      const create = renderColdLanding({ model: "prov/m1", thinking: "high" });
      const control = await screen.findByTestId("model-control");
      fireEvent.click(screen.getByRole("button", { name: "pick prov/m2" }));

      await waitFor(() => expect(control).toHaveAttribute("data-model", "prov/m2"));
      expect(useRuntimeStore.getState().draftModelSelection).toMatchObject({
        cwd: CWD,
        selection: { model: "prov/m2" },
      });
      expect(fetchMock.mock.calls.filter(([input, init]) =>
        String(input).startsWith("/api/model-selection/default")
        && (init?.method || "GET").toUpperCase() === "PUT",
      )).toHaveLength(0);
      expect(create).not.toHaveBeenCalled();
    });
  });

  it("keeps slash discovery, attachments and references session-free until send (AC-14)", async () => {
    stubCommands(SKILL_COMMAND);
    const create = vi.fn(async (): Promise<string> => "s2");
    useRuntimeStore.setState({ sessions: [], activeSessionId: null, createNewSession: create });
    renderWorkspaceLanding();
    await screen.findByTestId("model-control");

    act(() => { useUiStore.getState().addWorkspaceReference({ cwd: CWD, conversationKey: blankComposerDraftKey(CWD, "default"), path: "data/protein.csv", name: "protein.csv", isDir: false }); });
    await attachFile("protein.csv");
    await typeDraft("/skill:rev");

    const menu = await screen.findByRole("listbox");
    expect(within(menu).getByText("/skill:review")).toBeInTheDocument();
    expect(textarea()).toHaveValue("/skill:rev");
    expect(create).not.toHaveBeenCalled();
    expect(useRuntimeStore.getState().activeSessionId).toBeNull();
    expect(useRuntimeStore.getState().sessions).toEqual([]);
    expect(screen.getByText("protein.csv")).toBeInTheDocument();
    expect(screen.getByLabelText("Remove reference protein.csv")).toBeInTheDocument();
    expect(useUiStore.getState().workspaceReferences).toEqual([
      { cwd: CWD, conversationKey: blankComposerDraftKey(CWD, "default"), path: "data/protein.csv", name: "protein.csv", isDir: false },
    ]);
  });

  it("explains that /compact needs a session and keeps the draft on a blank conversation", async () => {
    const create = vi.fn(async () => "unexpected-session");
    const sendPrompt = vi.fn(async (): Promise<string | null> => null);
    const toast = vi.fn();
    useRuntimeStore.setState({ activeSessionId: null, createNewSession: create, sendPrompt });
    renderWorkspaceLanding(toast);
    await screen.findByTestId("model-control");
    await typeDraft("/compact");

    fireEvent.click(sendButton());

    await waitFor(() => expect(textarea()).toHaveValue("/compact"));
    expect(create).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("existing conversation"), "error");
  });

  it("does not initialize any workspace when discovery returns after a workspace switch", async () => {
    const create = vi.fn(async (): Promise<string> => "s2");
    const commandGate = deferred<void>();
    overrides.push((url) => {
      if (!url.includes("/api/composer/commands?")) return null;
      const workspace = new URL(url, "http://localhost").searchParams.get("cwd");
      if (workspace === CWD) return commandGate.promise.then(() => jsonResponse({ commands: [SKILL_COMMAND] }));
      return null;
    });
    // The real connect moves the store to the new workspace synchronously, before the
    // composer has had the chance to clear the previous workspace's draft.
    const connect = vi.fn(async (cwd: string) => { useRuntimeStore.setState({ cwd }); });
    useRuntimeStore.setState({ sessions: [], activeSessionId: null, model: "prov/m1", createNewSession: create, connect });
    const navigate = renderSwitchableLanding();
    await screen.findByTestId("model-control");

    await typeDraft("/skill:rev");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/composer/commands?") && String(url).includes(encodeURIComponent(CWD)))).toBe(true));
    // The user leaves while the old workspace catalogue may still be in flight.
    await act(async () => { navigate("/workspace/proj-b"); });
    await act(async () => {
      commandGate.resolve();
      await commandGate.promise;
    });

    expect(useRuntimeStore.getState().cwd).toBe("proj-b");
    expect(textarea()).toHaveValue("");
    expect(create).not.toHaveBeenCalled();
  });

  describe("discovered prompt commands", () => {
    it("offers a prompt command and accepts it with Tab without sending", async () => {
      stubCommands(PROMPT_COMMAND);
      const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
      useRuntimeStore.setState({ sendPrompt });
      await renderReady();
      await typeDraft("/sum");

      const menu = await screen.findByRole("listbox");
      expect(within(menu).getByText("/summarize")).toBeInTheDocument();

      fireEvent.keyDown(textarea(), { key: "Tab" });

      // Accepting a candidate only rewrites the draft: the prompt count stays at zero.
      await waitFor(() => expect(textarea()).toHaveValue("/summarize"));
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(textarea()).toHaveValue("/summarize");
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("offers a prompt command and accepts it with Enter without sending", async () => {
      stubCommands(PROMPT_COMMAND);
      const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
      useRuntimeStore.setState({ sendPrompt });
      await renderReady();
      await typeDraft("/sum");

      const menu = await screen.findByRole("listbox");
      expect(within(menu).getByText("/summarize")).toBeInTheDocument();

      fireEvent.keyDown(textarea(), { key: "Enter" });

      await waitFor(() => expect(textarea()).toHaveValue("/summarize"));
      expect(sendPrompt).not.toHaveBeenCalled();
      expect(screen.queryByRole("listbox")).toBeNull();
    });
  });

  it("does not show a previous workspace's prompt command when its response lands late", async () => {
    const firstGate = deferred<void>();
    const secondGate = deferred<void>();
    useRuntimeStore.setState({ sessions: [], activeSessionId: null });
    overrides.push((url) => {
      if (!url.includes("/api/composer/commands?")) return null;
      const workspace = new URL(url, "http://localhost").searchParams.get("cwd");
      if (workspace === CWD) return firstGate.promise.then(() => jsonResponse({ commands: [PROMPT_COMMAND] }));
      if (workspace === "proj-b") return secondGate.promise.then(() => jsonResponse({ commands: [{ name: "summaries", description: "Summarize a set", source: "prompt", group: "utility" }] }));
      return null;
    });
    const navigate = renderSwitchableLanding();
    await screen.findByTestId("model-control");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/composer/commands?") && String(url).includes(encodeURIComponent(CWD)))).toBe(true));
    await act(async () => { navigate("/workspace/proj-b"); });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/composer/commands?") && String(url).includes("proj-b"))).toBe(true));
    await typeDraft("/sum");

    await act(async () => {
      secondGate.resolve();
      await secondGate.promise;
    });

    const menu = await screen.findByRole("listbox");
    expect(within(menu).getByText("/summaries")).toBeInTheDocument();

    // The previous workspace's response lands only now, after the switch.
    await act(async () => {
      firstGate.resolve();
      await firstGate.promise;
    });
    await waitFor(() => expect(textarea()).toHaveValue("/sum"));
    expect(within(screen.getByRole("listbox")).queryByText("/summarize")).toBeNull();
    expect(within(screen.getByRole("listbox")).getByText("/summaries")).toBeInTheDocument();

  });
});

describe("prompt replay on the landing route", () => {
  const CLIENT_MESSAGE_ID = "8fd824aa-51d3-4f63-839c-09e021b7970b";

  function renderLandingWithLocation() {
    let location: string | null = null;
    function LocationProbe() {
      location = useLocation().pathname;
      return null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
          <MemoryRouter initialEntries={[`/workspace/${CWD}`]}>
            <LocationProbe />
            <Routes>
              <Route path="/workspace/:cwd" element={<WorkspaceProvider><LiveSessionPage /></WorkspaceProvider>} />
              {/* The replay adopts a session route this harness does not render. */}
              <Route path="*" element={null} />
            </Routes>
          </MemoryRouter>
        </FeedbackContext.Provider>
      </QueryClientProvider>,
    );
    return () => location;
  }

  function seedStrandedPrompt() {
    saveLocalPromptRequest({
      cwd: CWD,
      sessionId: "",
      clientMessageId: CLIENT_MESSAGE_ID,
      contentDigest: promptContentDigest("draw the curve"),
      text: "draw the curve",
      createdAt: Date.now(),
      status: "pending",
    });
  }

  it("replays a prompt stranded by a refresh during session creation and adopts its session", async () => {
    useRuntimeStore.setState({ sessions: [], activeSessionId: null });
    const sendPrompt = vi.fn(async (): Promise<string | null> => "session-created");
    const connect = vi.fn(async () => undefined);
    useRuntimeStore.setState({ connect, sendPrompt });
    seedStrandedPrompt();

    const location = renderLandingWithLocation();

    await waitFor(() => expect(location()).toBe(`/workspace/${CWD}/session/session-created`));
    // The recorded id is what makes the create idempotent on the server.
    expect(sendPrompt).toHaveBeenCalledWith("draw the curve", CLIENT_MESSAGE_ID);
    expect(connect).toHaveBeenCalledWith(CWD, undefined);
  });

  it("does not replay on a route that already names a session", async () => {
    const sendPrompt = vi.fn(async (): Promise<string | null> => "session-created");
    useRuntimeStore.setState({ sendPrompt });
    seedStrandedPrompt();

    renderReady();
    await act(async () => { await Promise.resolve(); });

    expect(sendPrompt).not.toHaveBeenCalled();
  });
});
