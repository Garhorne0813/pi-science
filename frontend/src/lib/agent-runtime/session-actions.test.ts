import { describe, expect, it, vi } from "vitest";

import { useRuntimeStore } from "./index";
import { emptyThread, foldEvent } from "./event-fold";
import { FakeEventSource, installRuntimeTestEnvironment, jsonResponse, state, promptAcceptedResponse } from "./test-helpers";
import { findLocalPromptRequest, localPromptRequests, pendingPromptRequests, promptContentDigest } from "../client/prompt-request-cache";
import type { ThreadBlock } from "../../types/thread";


installRuntimeTestEnvironment();


describe("runtime session actions", () => {
  it("shares blank runtime creation between completion and the first prompt", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") return pending;
      if (url.includes("/prompts?") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        return jsonResponse({ ok: true, status: "persisted", client_message_id: body.client_message_id, durable_message_id: "first-message" }, 202);
      }
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("completion-draft"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, status: "ready" });
    useRuntimeStore.getState().setDraft("/skill:review", "/workspace\0");
    const completion = useRuntimeStore.getState().createNewSession();
    const strictModeReplay = useRuntimeStore.getState().createNewSession();
    const prompt = useRuntimeStore.getState().sendPrompt("/skill:review");
    finish(jsonResponse({ id: "completion-draft", cwd: "/workspace" }));
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    FakeEventSource.instances[0].open();
    await expect(Promise.all([completion, strictModeReplay, prompt])).resolves.toEqual([
      "completion-draft", "completion-draft", "completion-draft",
    ]);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url) === "/api/sessions" && init?.method === "POST")).toHaveLength(1);
    expect(useRuntimeStore.getState().composerDrafts["/workspace\0"]?.value).toBe("/skill:review");
    useRuntimeStore.getState().disconnect();
  });

  it("discards a late blank runtime after switching conversations in the same workspace", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/sessions" && init?.method === "POST") return pending;
      if (String(input).startsWith("/api/sessions?")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, status: "ready" });
    const creating = useRuntimeStore.getState().createNewSession();
    const rejected = expect(creating).rejects.toThrow("Conversation changed");
    await useRuntimeStore.getState().connect("/workspace");
    finish(jsonResponse({ id: "obsolete-draft", cwd: "/workspace" }));
    await rejected;
    expect(useRuntimeStore.getState().activeSessionId).toBeNull();
    expect(useRuntimeStore.getState().status).toBe("ready");
    expect(useRuntimeStore.getState().thread.blocks).toEqual([]);
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).includes("/obsolete-draft?") && init?.method === "DELETE")).toBe(true);
  });

  it("keeps a late blank runtime the user has already opened", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") return pending;
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("obsolete-draft"));
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, status: "ready" });
    const creating = useRuntimeStore.getState().createNewSession();
    const rejected = expect(creating).rejects.toThrow("Conversation changed");
    // The runtime answered on the server and the user opened that session before the
    // creation response landed, which is the state the cleanup must not delete from.
    await useRuntimeStore.getState().connect("/workspace", "obsolete-draft");
    finish(jsonResponse({ id: "obsolete-draft", cwd: "/workspace" }));
    await rejected;

    expect(useRuntimeStore.getState().activeSessionId).toBe("obsolete-draft");
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).includes("/obsolete-draft?") && init?.method === "DELETE")).toBe(false);
  });

  it("does not fail a conversation the user switched to while a lazy creation failed", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") return pending;
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, status: "ready", working: false, turnLifecycle: "settled" });
    const sending = useRuntimeStore.getState().sendPrompt("hello");
    const rejected = expect(sending).rejects.toThrow();

    // The user opens another conversation while the first prompt is still waiting for its
    // runtime. The failure belongs to the conversation that was left behind.
    useRuntimeStore.setState({ activeSessionId: "session-b", status: "ready", working: false, turnLifecycle: "settled" });
    finish(jsonResponse({ error: "no usable model" }, 500));
    await rejected;

    const state = useRuntimeStore.getState();
    expect(state.activeSessionId).toBe("session-b");
    expect(state.turnLifecycle).toBe("settled");
    expect(state.status).toBe("ready");
    expect(state.thread.blocks.filter((block) => block.kind === "status-line")).toEqual([]);
  });

  it("does not create ghost sessions when StrictMode reopens a workspace route", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await useRuntimeStore.getState().connect("/workspace");
    useRuntimeStore.getState().disconnect();
    await useRuntimeStore.getState().connect("/workspace");

    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/sessions")).toBe(false);
    expect(useRuntimeStore.getState().activeSessionId).toBeNull();
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("shares concurrent initial reads for the same session", async () => {
    let resolveMessages!: (response: Response) => void;
    const messages = new Promise<Response>((resolve) => { resolveMessages = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return messages;
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = useRuntimeStore.getState().connect("/workspace", "session-a");
    const second = useRuntimeStore.getState().connect("/workspace", "session-a");
    resolveMessages(jsonResponse({ messages: [] }));
    await Promise.all([first, second]);

    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/messages"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/state"))).toHaveLength(1);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("shares concurrent older-page loads and advances the current cursor", async () => {
    useRuntimeStore.setState({
      activeSessionId: "session-a",
      cwd: "/workspace",
      thread: {
        blocks: [{ kind: "agent", id: "agent-new", parts: [{ id: "agent-new", text: "newest" }] }],
        index: { "agent-new": 0 },
        loaded: true,
      },
      historyCursor: "cursor-newest",
      historyHasMore: true,
      historyLoading: false,
    });
    let resolvePage!: (response: Response) => void;
    const page = new Promise<Response>((resolve) => { resolvePage = resolve; });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages?")) return page;
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = useRuntimeStore.getState().loadOlderMessages();
    const second = useRuntimeStore.getState().loadOlderMessages();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolvePage(jsonResponse({ messages: [
      { id: "user-old", role: "user", content: [{ type: "text", text: "older prompt" }] },
      { id: "agent-old", role: "assistant", content: [{ type: "text", text: "older answer" }] },
    ], next_cursor: "cursor-older", has_more: true, snapshot_version: "v2" }));

    await expect(Promise.all([first, second])).resolves.toEqual([2, 2]);
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/session-a/messages?cwd=%2Fworkspace&before=cursor-newest", expect.anything());
    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual(["user-old", "agent-old", "agent-new"]);
    expect(useRuntimeStore.getState().historyCursor).toBe("cursor-older");
    expect(useRuntimeStore.getState().historyHasMore).toBe(true);
  });

  it("does not let a delayed persisted artifact snapshot roll back a live summary", async () => {
    useRuntimeStore.setState({
      activeSessionId: "session-artifact-race",
      cwd: "/workspace",
      thread: {
        blocks: [
          { kind: "user", id: "user-new", text: "prompt" },
          { kind: "agent", id: "agent-new", parts: [{ id: "agent-new", text: "answer" }] },
        ],
        index: { "user-new": 0, "agent-new": 1 },
        loaded: true,
      },
      historyCursor: "cursor-newest",
      historyHasMore: true,
      historyLoading: false,
    });
    let resolveArtifacts!: (response: Response) => void;
    const artifacts = new Promise<Response>((resolve) => { resolveArtifacts = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages?")) {
        return jsonResponse({ messages: [], next_cursor: null, has_more: false, snapshot_version: "v2" });
      }
      if (url.includes("/artifacts?")) return artifacts;
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().loadOlderMessages();
    useRuntimeStore.setState((current) => ({
      thread: foldEvent(current.thread, {
        type: "turn.artifacts",
        sessionId: "session-artifact-race",
        turnId: "turn-1",
        assistantMessageId: "agent-new",
        revision: 3,
        seq: 9,
        artifacts: [{ path: "new.csv", kind: "table", mime: "text/csv", size: 3 }],
      }),
    }));
    resolveArtifacts(jsonResponse({ turns: [{
      turn_id: "turn-1",
      session_id: "session-artifact-race",
      assistant_message_id: "agent-new",
      turn_ordinal: 1,
      ended_at: "2026-09-22T00:00:00.000Z",
      artifacts: [{ path: "old.csv", kind: "table", mime: "text/csv", size: 1 }],
    }] }));

    await vi.waitFor(() => {
      expect(useRuntimeStore.getState().thread.blocks.at(-1)).toMatchObject({
        kind: "artifact-summary",
        revision: 3,
        sequence: 9,
        artifacts: [{ path: "new.csv" }],
      });
    });
  });

  it("retries one transient older-page failure without stranding pagination", async () => {
    useRuntimeStore.setState({
      activeSessionId: "session-a",
      cwd: "/workspace",
      thread: emptyThread(),
      historyCursor: "cursor-newest",
      historyHasMore: true,
      historyLoading: false,
    });
    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes("/messages?")) throw new Error(`Unexpected request: ${String(input)}`);
      attempts += 1;
      if (attempts === 1) return jsonResponse({ error: "backend restarting" }, 503);
      return jsonResponse({
        messages: [{ id: "user-old", role: "user", content: [{ type: "text", text: "older" }] }],
        next_cursor: null,
        has_more: false,
        snapshot_version: "v2",
      });
    }));

    await expect(useRuntimeStore.getState().loadOlderMessages()).resolves.toBe(1);
    expect(attempts).toBe(2);
    expect(useRuntimeStore.getState().historyHasMore).toBe(false);
    expect(useRuntimeStore.getState().thread.blocks[0]?.id).toBe("user-old");
  });

  it("restores persisted session titles before slow session activation finishes", async () => {
    let resolveMessages!: (response: Response) => void;
    let resolveState!: (response: Response) => void;
    const messages = new Promise<Response>((resolve) => { resolveMessages = resolve; });
    const runtimeState = new Promise<Response>((resolve) => { resolveState = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return messages;
      if (url.includes("/state")) return runtimeState;
      if (url.startsWith("/api/sessions?")) {
        return jsonResponse([{
          id: "session-a",
          cwd: "/workspace",
          name: "Persisted experiment title",
          updated_at: "2026-01-01T00:00:00Z",
        }]);
      }
      throw new Error(`Unexpected request: ${url}`);
    }));

    const connecting = useRuntimeStore.getState().connect("/workspace", "session-a");

    // The activation requests are deliberately still pending. The session
    // list must already carry the server-persisted title after a page refresh.
    await vi.waitFor(() => {
      expect(useRuntimeStore.getState().sessions).toContainEqual(
        expect.objectContaining({ id: "session-a", name: "Persisted experiment title" }),
      );
    });

    resolveMessages(jsonResponse({ messages: [] }));
    resolveState(jsonResponse(state("session-a")));
    await connecting;
  });

  it("keeps a tail-only history page contiguous until older pagination runs", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("before=tail-cursor")) {
        return jsonResponse({
          messages: [{
            id: "agent-earlier",
            role: "assistant",
            content: [{ type: "text", text: "earlier answer" }],
          }],
          next_cursor: null,
          has_more: false,
          snapshot_version: "v1",
        });
      }
      if (url.includes("/messages")) {
        return jsonResponse({ messages: [{ id: "agent-old", role: "assistant", content: [{ type: "text", text: "tail answer" }] }], next_cursor: "tail-cursor", has_more: true, snapshot_version: "v1" });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");

    expect(useRuntimeStore.getState().thread.blocks).toEqual([
      {
        kind: "agent",
        id: "agent-old",
        durableMessageId: "agent-old",
        parts: [{ id: "agent-old", text: "tail answer" }],
        timestamp: undefined,
      },
    ]);
    expect(useRuntimeStore.getState().historyCursor).toBe("tail-cursor");
    expect(useRuntimeStore.getState().historyHasMore).toBe(true);
    expect(fetch).not.toHaveBeenCalledWith("/api/sessions/session-a/messages/index?cwd=%2Fworkspace", expect.anything());

    await expect(useRuntimeStore.getState().loadOlderMessages()).resolves.toBe(1);
    expect(useRuntimeStore.getState().thread.blocks).toMatchObject([
      { kind: "agent", id: "agent-earlier", durableMessageId: "agent-earlier" },
      { kind: "agent", id: "agent-old", durableMessageId: "agent-old" },
    ]);
  });

  it("restores authoritative running, model, thinking and history state", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        return jsonResponse({ messages: [{
          id: "user-1",
          role: "user",
          content: [{ type: "text", text: "hello" }],
        }] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a", { is_streaming: true, mcp_diagnostics: ["paper-search: connection closed"] }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].open();

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBe("session-a");
    expect(current.working).toBe(true);
    expect(current.turnLifecycle).toBe("active");
    expect(current.model).toBe("custom-custom-api/gpt-5.6-luna");
    expect(current.thinking).toBe("max");
    expect(current.contextTokens).toBe(24000);
    expect(current.mcpDiagnostics).toEqual(["paper-search: connection closed"]);
    expect(current.contextWindow).toBe(128000);
    expect(current.contextPercent).toBe(18.75);
    expect(current.compactionThresholdPercent).toBe(85);
    expect(current.thread.blocks[0]).toMatchObject({ kind: "user", text: "hello" });
    expect(current.status).toBe("ready");
  });

  it("restores compaction as active and queued messages as queued", async () => {
    let runtimeState = state("session-a", { is_compacting: true });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [{ id: "user-compact", role: "user", content: [{ type: "text", text: "compact" }] }] });
      if (url.includes("/state")) return jsonResponse(runtimeState);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, turnLifecycle: "active" });

    useRuntimeStore.getState().disconnect();
    runtimeState = state("session-a", { pending_message_count: 1 });
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, turnLifecycle: "queued" });
  });

  it("restores a pending interaction as waiting", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [{ id: "user-waiting", role: "user", content: [{ type: "text", text: "confirm" }] }] });
      if (url.includes("/state")) return jsonResponse(state("session-waiting", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-waiting",
      pendingInteraction: { requestId: "question-1", method: "confirm", title: "Continue?" },
    });

    await useRuntimeStore.getState().connect("/workspace", "session-waiting");
    expect(useRuntimeStore.getState()).toMatchObject({ working: false, turnLifecycle: "waiting" });
  });

  it.each([
    [{ is_streaming: true }, "active"],
    [{ is_compacting: true }, "active"],
    [{ pending_message_count: 1 }, "queued"],
  ] as const)("keeps a new remote turn busy when history only holds the previous final (%j)", async (busyState, lifecycle) => {
    const userBlock: ThreadBlock = { kind: "user", id: "user-final", text: "finished?", timestamp: "2026-09-24T12:00:00.000Z" };
    const finalBlock: ThreadBlock = { kind: "agent", id: "agent-final", presentationRole: "final", parts: [{ id: "answer", text: "Done." }] };
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-final",
      thread: { blocks: [userBlock, finalBlock], index: { "user-final": 0, "agent-final": 1 }, loaded: true },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-final", busyState));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-final");
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, turnLifecycle: lifecycle });
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({ id: "agent-final", presentationRole: "final" }));
    await expect(useRuntimeStore.getState().sendPrompt("another prompt")).rejects.toThrow(
      "The current conversation is still running",
    );
  });

  it("checks the final answer on the reducer's active turn owner", async () => {
    const blocks: ThreadBlock[] = [
      { kind: "user", id: "user-active", turnId: "turn-active", text: "still working" },
      { kind: "agent", id: "agent-active", turnId: "turn-active", partial: true, parts: [{ id: "active-part", text: "Working" }] },
      { kind: "user", id: "user-later", turnId: "turn-later", text: "completed later turn" },
      { kind: "agent", id: "agent-later", turnId: "turn-later", presentationRole: "final", parts: [{ id: "later-answer", text: "Done." }] },
    ];
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-owner",
      thread: { blocks, index: Object.fromEntries(blocks.map((block, index) => [block.id, index])), loaded: true, foldState: { activeTurnId: "turn-active" } as never },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-owner", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-owner");
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, turnLifecycle: "active" });
  });

  it("keeps a partial questionnaire busy until its bridge request arrives", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-a",
      working: true,
      pendingQuestionnaire: { toolCallId: "call-q1", questions: [] },
    });

    await useRuntimeStore.getState().connect("/workspace", "session-a");

    expect(useRuntimeStore.getState().working).toBe(true);
    expect(useRuntimeStore.getState().pendingQuestionnaire?.toolCallId).toBe("call-q1");
    await expect(useRuntimeStore.getState().sendPrompt("do not interrupt")).rejects.toThrow(
      "The current conversation is still running",
    );
  });

  it("ignores a stale history response after switching sessions", async () => {
    let resolveFirst!: (response: Response) => void;
    const firstMessages = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("session-a/messages")) return firstMessages;
      if (url.includes("session-a/state")) return jsonResponse(state("session-a"));
      if (url.includes("session-b/messages")) {
        return jsonResponse({ messages: [{
          id: "user-b",
          role: "user",
          content: [{ type: "text", text: "session B" }],
        }] });
      }
      if (url.includes("session-b/state")) return jsonResponse(state("session-b"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    const firstConnect = useRuntimeStore.getState().connect("/workspace", "session-a");
    await Promise.resolve();
    await useRuntimeStore.getState().connect("/workspace", "session-b");
    resolveFirst(jsonResponse({ messages: [{
      id: "user-a",
      role: "user",
      content: [{ type: "text", text: "stale A" }],
    }] }));
    await firstConnect;

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBe("session-b");
    expect(current.thread.blocks).toHaveLength(1);
    expect(current.thread.blocks[0]).toMatchObject({ kind: "user", text: "session B" });
  });

  it("creates exactly one conversation on the first message from an empty workspace", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") {
        return jsonResponse({ id: "session-first", cwd: "/workspace" });
      }
      if (url.includes("session-first/prompts?")) return promptAcceptedResponse(init);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    useRuntimeStore.setState({ cwd: "/workspace", status: "ready" });

    await useRuntimeStore.getState().sendPrompt("first question");

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBe("session-first");
    expect(current.working).toBe(true);
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "user", text: "first question", timestamp: expect.any(String) }),
    );
    expect(current.sessions).toContainEqual(expect.objectContaining({ id: "session-first", name: "first question" }));
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/sessions")).toHaveLength(1);
  });

  it("assigns different request IDs to separate sends with identical text", async () => {
    const sentIds: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/prompts?") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { client_message_id: string };
        sentIds.push(body.client_message_id);
        return jsonResponse({ ok: true, status: "persisted", client_message_id: body.client_message_id, durable_message_id: `durable-${sentIds.length}` }, 202);
      }
      if (url.includes("/messages?")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-same-text"));
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ activeSessionId: "session-same-text", cwd: "/workspace", status: "ready" });

    await useRuntimeStore.getState().sendPrompt("status");
    useRuntimeStore.setState({ working: false, turnLifecycle: "settled" });
    await useRuntimeStore.getState().sendPrompt("status");
    useRuntimeStore.getState().disconnect();

    expect(sentIds).toHaveLength(2);
    expect(sentIds[0]).not.toBe(sentIds[1]);
    expect(useRuntimeStore.getState().thread.blocks.filter((block) => block.kind === "user")).toHaveLength(2);
  });

  it("reuses the prior ID only when retrying a specific rejected message", async () => {
    const sentIds: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/prompt-requests/")) {
        const id = url.split("/prompt-requests/")[1]!.split("?")[0]!;
        return jsonResponse({ ok: true, status: "rejected", client_message_id: id, error_code: "runtime_busy" });
      }
      if (url.includes("/prompts?") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { client_message_id: string };
        sentIds.push(body.client_message_id);
        if (sentIds.length === 1) return jsonResponse({ ok: false, status: "rejected", client_message_id: body.client_message_id, code: "runtime_busy" }, 409);
        return jsonResponse({ ok: true, status: "persisted", client_message_id: body.client_message_id, durable_message_id: "durable-retry" }, 202);
      }
      if (url.includes("/messages?")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-retry"));
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ activeSessionId: "session-retry", cwd: "/workspace", status: "ready" });

    await expect(useRuntimeStore.getState().sendPrompt("status")).rejects.toThrow();
    const firstBlock = useRuntimeStore.getState().thread.blocks.find((block) => block.kind === "user");
    if (!firstBlock || firstBlock.kind !== "user" || !firstBlock.client_message_id) throw new Error("optimistic send ID missing");
    await useRuntimeStore.getState().sendPrompt("status", firstBlock.client_message_id);
    useRuntimeStore.getState().disconnect();

    expect(sentIds).toEqual([firstBlock.client_message_id, firstBlock.client_message_id]);
    expect(useRuntimeStore.getState().thread.blocks.filter((block) => block.kind === "user")).toHaveLength(1);
  });

  it("keeps independent blank conversations when another blank conversation is created", async () => {
    let counter = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") {
        counter += 1;
        return jsonResponse({ id: `blank-${counter}`, cwd: "/workspace" });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ cwd: "/workspace", status: "ready" });

    await useRuntimeStore.getState().createNewSession();
    await useRuntimeStore.getState().createNewSession();

    expect(useRuntimeStore.getState().activeSessionId).toBe("blank-2");
    expect(useRuntimeStore.getState().sessions.map((session) => session.id)).toEqual(["blank-2", "blank-1"]);
  });

  it("settles a new conversation after the route reuses an already-open SSE connection", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") {
        return jsonResponse({ id: "blank-route", cwd: "/workspace" });
      }
      if (url.includes("blank-route/messages")) return jsonResponse({ messages: [] });
      if (url.includes("blank-route/state")) return jsonResponse(state("blank-route"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ cwd: "/workspace", status: "ready" });

    const createPromise = useRuntimeStore.getState().createNewSession();
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    FakeEventSource.instances[0].open();
    await expect(createPromise).resolves.toBe("blank-route");

    // LiveSessionPage calls connect again after navigation to the new route.
    await useRuntimeStore.getState().connect("/workspace", "blank-route");

    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("keeps durable history visible when runtime activation is busy", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        return jsonResponse({ messages: [{
          id: "user-1",
          role: "user",
          content: [{ type: "text", text: "saved history" }],
        }] });
      }
      if (url.includes("/state")) {
        return jsonResponse({ ok: false, code: "busy", error: "another conversation is running" }, 409);
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-b");

    const current = useRuntimeStore.getState();
    expect(current.status).toBe("error");
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "user", text: "saved history" }),
    );
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "status-line", text: "another conversation is running" }),
    );
  });

  it("does not let an initial history snapshot erase a prompt sent during connect", async () => {
    let resolveMessages!: (response: Response) => void;
    let resolveState!: (response: Response) => void;
    const messages = new Promise<Response>((resolve) => { resolveMessages = resolve; });
    const runtimeState = new Promise<Response>((resolve) => { resolveState = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return messages;
      if (url.includes("/state")) return runtimeState;
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    const connecting = useRuntimeStore.getState().connect("/workspace", "session-a");
    await Promise.resolve();
    await useRuntimeStore.getState().sendPrompt("do not disappear");
    resolveMessages(jsonResponse({ messages: [] }));
    resolveState(jsonResponse(state("session-a")));
    await connecting;

    const current = useRuntimeStore.getState();
    expect(current.working).toBe(true);
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "user", text: "do not disappear" }),
    );
  });

  it("does not let a stale state snapshot clear live working activity", async () => {
    let resolveMessages!: (response: Response) => void;
    let resolveState!: (response: Response) => void;
    const messages = new Promise<Response>((resolve) => { resolveMessages = resolve; });
    const runtimeState = new Promise<Response>((resolve) => { resolveState = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return messages;
      if (url.includes("/state")) return runtimeState;
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    const connecting = useRuntimeStore.getState().connect("/workspace", "session-a");
    await Promise.resolve();
    FakeEventSource.instances[0].emit("operation.started", {
      type: "operation.started",
      sessionId: "session-a",
    });
    FakeEventSource.instances[0].emit("message.delta", {
      type: "message.delta",
      sessionId: "session-a",
      partId: "assistant-live",
      text: "still working",
    });
    resolveMessages(jsonResponse({ messages: [] }));
    resolveState(jsonResponse(state("session-a")));
    await connecting;

    const current = useRuntimeStore.getState();
    expect(current.working).toBe(true);
    expect(current.status).toBe("ready");
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "assistant-live", partial: true }),
    );
  });

  it("does not mark a running backend turn idle when the conversation view unmounts", () => {
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-a",
      status: "ready",
      working: true,
    });

    useRuntimeStore.getState().disconnect();

    expect(useRuntimeStore.getState().status).toBe("offline");
    expect(useRuntimeStore.getState().working).toBe(true);
  });

  it("switches to another session while the previous session keeps running", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-b"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-a",
      status: "ready",
      working: true,
    });

    await useRuntimeStore.getState().connect("/workspace", "session-b");

    expect(useRuntimeStore.getState().activeSessionId).toBe("session-b");
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("treats live output as proof of acceptance when the prompt acknowledgement fails", async () => {
    let rejectPrompt!: (error: Error) => void;
    const promptResponse = new Promise<Response>((_resolve, reject) => { rejectPrompt = reject; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompt")) return promptResponse;
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");

    const sending = useRuntimeStore.getState().sendPrompt("accepted despite timeout");
    FakeEventSource.instances[0].emit("message.delta", {
      type: "message.delta",
      sessionId: "session-a",
      text: "answer started",
    });
    rejectPrompt(new Error("network timeout"));
    await expect(sending).resolves.toBeNull();

    const current = useRuntimeStore.getState();
    expect(current.working).toBe(true);
    expect(current.status).toBe("ready");
    expect(current.thread.blocks.some(
      (block) => block.kind === "status-line" && block.text.includes("network timeout"),
    )).toBe(false);
  });

  it("keeps Stop visible after an ambiguous prompt timeout until abort", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompt")) {
        return jsonResponse({ ok: false, code: "timeout", error: "request timeout after 30s" }, 504);
      }
      if (url.includes("/abort")) return jsonResponse({ ok: true });
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");

    await expect(useRuntimeStore.getState().sendPrompt("ambiguous")).rejects.toThrow("request timeout");
    expect(useRuntimeStore.getState().working).toBe(true);
    expect(useRuntimeStore.getState().turnLifecycle).toBe("active");
    expect(useRuntimeStore.getState().status).toBe("error");

    await useRuntimeStore.getState().abort();
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(useRuntimeStore.getState().turnLifecycle).toBe("aborted");
    expect(useRuntimeStore.getState().status).toBe("ready");

    FakeEventSource.instances[0].emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-a" });
    expect(useRuntimeStore.getState().turnLifecycle).toBe("aborted");
  });

  it.each([
    { busy: false, hasReceipt: true }, { busy: true, hasReceipt: true },
    { busy: false, hasReceipt: false }, { busy: true, hasReceipt: false },
  ])("ends an uncertain prompt wait with receipt=$hasReceipt and Worker busy=$busy", async ({ busy, hasReceipt }) => {
    const sessionId = "end-prompt-wait";
    const cwd = "/workspace";
    const sentIds: string[] = [];
    let dismissed = false;
    let lateStatus: "accepted" | "persisted" | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/prompts?") && init?.method === "POST") {
        const { client_message_id: id } = JSON.parse(String(init.body));
        sentIds.push(id);
        if (sentIds.length === 1 && !hasReceipt) throw new TypeError("request timeout");
        return sentIds.length === 1
          ? jsonResponse({ ok: false, code: "timeout", error: "request timeout" }, 504)
          : jsonResponse({ ok: true, status: "persisted", client_message_id: id, durable_message_id: "new-entry" }, 202);
      }
      if (url.includes("/prompt-requests/")) {
        if (init?.method === "POST" && url.includes("/dismiss?")) dismissed = true;
        if (!hasReceipt) {
          return lateStatus
            ? jsonResponse({ ok: true, status: lateStatus, client_message_id: sentIds[0], durable_message_id: "original-entry" })
            : jsonResponse({ ok: false, code: "prompt_request_not_found", error: "prompt request not found" }, 404);
        }
        return jsonResponse({
          ok: true, status: "indeterminate", client_message_id: sentIds[0],
          ...(dismissed ? { dismissed_at: "2026-12-01T00:00:00.000Z" } : {}),
        });
      }
      if (url.includes("/state")) return jsonResponse({ ...state(sessionId), is_streaming: dismissed && busy });
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ activeSessionId: sessionId, cwd, status: "ready" });
    await expect(useRuntimeStore.getState().sendPrompt("original")).rejects.toThrow("request timeout");
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, promptRequestToDismiss: sentIds[0] });

    await expect(useRuntimeStore.getState().dismissPromptRequest(sentIds[0]!)).resolves.toMatchObject({ dismissed_at: expect.any(String) });
    expect(useRuntimeStore.getState()).toMatchObject({ working: busy, promptRequestToDismiss: null });
    expect(useRuntimeStore.getState().thread.blocks.filter((block) => block.kind === "user")).toEqual([]);
    if (!hasReceipt) {
      expect(localPromptRequests(cwd, sessionId)).toEqual([
        expect.objectContaining({ clientMessageId: sentIds[0], status: "indeterminate", waitDismissed: true, text: "" }),
      ]);
      expect(pendingPromptRequests(cwd)).toEqual([]);
      expect(findLocalPromptRequest(cwd, sessionId, promptContentDigest("original"))).toBeNull();
      lateStatus = "accepted";
    }
    if (!busy) {
      await expect(useRuntimeStore.getState().sendPrompt("original", sentIds[0])).resolves.toBe(sessionId);
      expect(sentIds).toHaveLength(1);
      if (!hasReceipt) {
        lateStatus = "persisted";
        await expect(useRuntimeStore.getState().sendPrompt("original", sentIds[0])).resolves.toBe(sessionId);
        expect(localPromptRequests(cwd, sessionId)).toEqual([]);
        expect(sentIds).toHaveLength(1);
      }
      await expect(useRuntimeStore.getState().sendPrompt("new")).resolves.toBe(sessionId);
      expect(sentIds).toHaveLength(2);
      expect(sentIds[0]).not.toBe(sentIds[1]);
    }
    useRuntimeStore.getState().disconnect();
  });

  it("does not end the wait when the server reports the session is missing", async () => {
    const id = "original-id";
    useRuntimeStore.setState({
      activeSessionId: "missing-session", cwd: "/workspace", working: true,
      promptRequestToDismiss: id, promptDeliveryNotice: "indeterminate",
    });
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: false, code: "not_found", error: "session not found" }, 404));
    vi.stubGlobal("fetch", fetchMock);
    await expect(useRuntimeStore.getState().dismissPromptRequest(id)).rejects.toMatchObject({ code: "not_found" });
    expect(useRuntimeStore.getState()).toMatchObject({ promptRequestToDismiss: id, working: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps the original recovery ID when a 2xx response refers to a different request", async () => {
    let requestId: string | undefined;
    const sessionId = "mismatched-response";
    const cwd = "/workspace";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/prompts?")) {
        requestId = JSON.parse(String(init?.body)).client_message_id;
        return jsonResponse({ ok: true, status: "persisted", client_message_id: "other-request", durable_message_id: "other-entry" }, 202);
      }
      return jsonResponse(state(sessionId));
    }));
    useRuntimeStore.setState({ activeSessionId: sessionId, cwd, status: "ready" });
    await expect(useRuntimeStore.getState().sendPrompt("original")).rejects.toThrow("invalid response payload");
    expect(useRuntimeStore.getState()).toMatchObject({ promptRequestToDismiss: requestId, working: true });
    expect(localPromptRequests(cwd, sessionId)).toEqual([expect.objectContaining({ clientMessageId: requestId, status: "indeterminate" })]);
    const users = useRuntimeStore.getState().thread.blocks.filter((block) => block.kind === "user");
    expect(users).toEqual([expect.objectContaining({ client_message_id: requestId, deliveryStatus: "indeterminate" })]);
    expect(users[0]?.id).not.toBe("other-entry");
    useRuntimeStore.getState().disconnect();
  });

  it("settles the local turn when abort reports a structured runtime eviction", async () => {
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-evicted",
      working: true,
      turnLifecycle: "active",
      status: "error",
    });
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      ok: false,
      code: "runtime_evicted",
      error: "Pi runtime was evicted",
    }, 410)));

    await expect(useRuntimeStore.getState().abort()).resolves.toBeUndefined();
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(useRuntimeStore.getState().turnLifecycle).toBe("aborted");
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("reconciles a non-eviction abort error against authoritative idle state", async () => {
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-abort-error",
      working: true,
      turnLifecycle: "active",
      status: "ready",
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/abort")) return jsonResponse({ ok: false, code: "abort_failed", error: "abort failed" }, 500);
      if (url.includes("/state")) return jsonResponse(state("session-abort-error"));
      throw new Error(`Unexpected request: ${url}`);
    }));

    await expect(useRuntimeStore.getState().abort()).rejects.toThrow("abort failed");
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(useRuntimeStore.getState().turnLifecycle).toBe("aborted");
    expect(useRuntimeStore.getState().status).toBe("error");
  });

  it("clears active conversation state when deleting the active session", async () => {
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "active-to-delete",
      sessions: [{ id: "active-to-delete", cwd: "/workspace", created_at: "2026-01-01T00:00:00Z" }],
      historyCursor: "cursor-123",
      historyHasMore: true,
      thread: { blocks: [{ id: "b1", kind: "text", text: "draft" } as never], index: { b1: 0 }, loaded: true },
      pendingQuestionnaire: { id: "q1", questions: [] } as never,
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/sessions/active-to-delete")) return jsonResponse({ ok: true });
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().deleteSession("active-to-delete");

    const state = useRuntimeStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.sessions).toEqual([]);
    expect(state.historyCursor).toBeNull();
    expect(state.historyHasMore).toBe(false);
    expect(state.thread).toEqual(emptyThread());
    expect(state.pendingQuestionnaire).toBeNull();
    expect(state.status).toBe("ready");
    vi.unstubAllGlobals();
  });

  it("removes deleted durable sessions instead of resurrecting them as optimistic", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${String(input)}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: null,
      sessions: [{
        id: "deleted-session",
        cwd: "/workspace",
        created_at: "2026-01-01T00:00:00Z",
      }],
    });

    await useRuntimeStore.getState().loadSessions();

    expect(useRuntimeStore.getState().sessions).toEqual([]);
  });

  it("adopts the replacement session ID when a stale blank runtime reloads a custom model", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("old-blank/messages")) return jsonResponse({ messages: [] });
      if (url.includes("old-blank/state")) return jsonResponse(state("old-blank"));
      if (url.includes("old-blank/model")) {
        return jsonResponse({
          ok: true,
          id: "new-blank",
          model: "custom-new/luna",
          thinking: "max",
          restarted: true,
          replaced_blank: true,
        });
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "old-blank");
    const replacementId = await useRuntimeStore.getState().setModel("custom-new/luna", "max");

    const current = useRuntimeStore.getState();
    expect(replacementId).toBe("new-blank");
    expect(current.activeSessionId).toBe("new-blank");
    expect(current.model).toBe("custom-new/luna");
    expect(current.thinking).toBe("max");
    expect(current.sessions[0]).toMatchObject({ id: "new-blank", cwd: "/workspace" });
    expect(FakeEventSource.instances.at(-1)?.url).toContain("/api/sessions/new-blank/events");
  });

  it("keeps a successful fork active when its first history read fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("parent/fork")) return jsonResponse({ ok: true, id: "forked" });
      if (url.includes("forked/messages")) return jsonResponse({ error: "temporary read failure" }, 503);
      if (url.startsWith("/api/sessions?")) {
        return jsonResponse([{ id: "forked", cwd: "/workspace" }]);
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "parent",
      status: "ready",
      sessions: [{ id: "parent", cwd: "/workspace" }],
    });

    await expect(useRuntimeStore.getState().forkSession("parent")).resolves.toBe("forked");

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBe("forked");
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "status-line", text: "temporary read failure" }),
    );
  });

  it("keeps a live turn running while the session is created lazily", async () => {
    // sendPrompt inserts the optimistic prompt, arms the turn, and only then
    // awaits createNewSession. Writing an idle/settled state from that
    // creation round trip renders the running turn as "Completed" until
    // sendPrompt re-arms it.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url === "/api/sessions") return jsonResponse({ id: "session-new", cwd: "/workspace" });
      if (url.includes("/messages")) return jsonResponse({ messages: [], next_cursor: null, has_more: false, snapshot_version: "v1" });
      if (url.includes("/state")) return jsonResponse(state("session-new"));
      throw new Error(`Unexpected request: ${url}`);
    }));
    const optimistic: ThreadBlock = { kind: "user", id: "user-1", text: "make SVG", client_message_id: "req" };
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: null,
      thread: { blocks: [optimistic], index: { "user-1": 0 }, loaded: true },
      working: true,
      turnLifecycle: "active",
    });

    await useRuntimeStore.getState().createNewSession();

    const after = useRuntimeStore.getState();
    expect(after.turnLifecycle).toBe("active");
    expect(after.working).toBe(true);
    expect(after.thread.blocks.map((block) => block.id)).toEqual(["user-1"]);
  });
  it("consumes an explicit workspace draft only when session creation succeeds", async () => {
    let fail = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init: RequestInit = {}) => {
      if (String(input) === "/api/sessions") return fail ? jsonResponse({ error: "temporarily unavailable" }, 503) : jsonResponse({ id: "draft-session", cwd: "/workspace" });
      throw new Error(`Unexpected request: ${input}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const draft = { cwd: "/workspace", selection: { model: "deepseek/deepseek-flash", thinking: "high" as const } };
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, draftModelSelection: draft });
    await expect(useRuntimeStore.getState().createNewSession()).rejects.toThrow();
    expect(useRuntimeStore.getState().draftModelSelection).toBe(draft);
    fail = false;
    await expect(useRuntimeStore.getState().createNewSession()).resolves.toBe("draft-session");
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ cwd: "/workspace", config: draft.selection });
    expect(useRuntimeStore.getState().draftModelSelection).toBeNull();
  });
  it("does not apply or consume another workspace's draft", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init: RequestInit = {}) => jsonResponse({ id: "default-session", cwd: "/workspace" }));
    vi.stubGlobal("fetch", fetchMock);
    const draft = { cwd: "/other", selection: { model: "deepseek/deepseek-flash", thinking: "high" as const } };
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, draftModelSelection: draft });
    await useRuntimeStore.getState().createNewSession();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ config: {} });
    expect(useRuntimeStore.getState().draftModelSelection).toBe(draft);
  });

});

it("passes a confirmed draft at creation, preserves it on failure and consumes it only once", async () => {
  let fail = true;
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init: RequestInit = {}) => fail
    ? jsonResponse({ error: "retry" }, 503) : jsonResponse({ id: "draft-approved", cwd: "/workspace" }));
  vi.stubGlobal("fetch", fetchMock);
  const draft = { cwd: "/workspace", approval: { mode: "full" as const, acknowledgeFullAccess: true } };
  useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, draftApproval: draft });
  await expect(useRuntimeStore.getState().createNewSession()).rejects.toThrow();
  expect(useRuntimeStore.getState().draftApproval).toBe(draft);
  fail = false;
  await useRuntimeStore.getState().createNewSession();
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ initialApproval: draft.approval });
  expect(useRuntimeStore.getState().draftApproval).toBeNull();
  await useRuntimeStore.getState().createNewSession();
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).not.toHaveProperty("initialApproval");
});

it("ignores and retains approval drafts from another workspace", async () => {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init: RequestInit = {}) => jsonResponse({ id: "other-draft", cwd: "/workspace" }));
  vi.stubGlobal("fetch", fetchMock);
  const draft = { cwd: "/other", approval: { mode: "full" as const, acknowledgeFullAccess: true } };
  useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, draftApproval: draft });
  await useRuntimeStore.getState().createNewSession();
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).not.toHaveProperty("initialApproval");
  expect(useRuntimeStore.getState().draftApproval).toBe(draft);
});

describe("session create idempotency", () => {
  it("forwards the create idempotency key to the server", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ id: "keyed-session", cwd: "/workspace" });
      }
      if (url.includes("keyed-session/messages")) return jsonResponse({ messages: [] });
      if (url.includes("keyed-session/state")) return jsonResponse(state("keyed-session"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: null, status: "ready" });
    await useRuntimeStore.getState().createNewSession({ idempotencyKey: "retry-key" });
    expect(bodies).toEqual([{ cwd: "/workspace", config: {}, idempotencyKey: "retry-key" }]);
    useRuntimeStore.getState().disconnect();
  });

  it("replays a first send with the same create key", async () => {
    const createKeys: (string | undefined)[] = [];
    const sentIds: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { idempotencyKey?: string };
        createKeys.push(body.idempotencyKey);
        return jsonResponse({ id: "adopted-session", cwd: "/workspace" });
      }
      if (url.includes("/prompts?") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { client_message_id: string };
        sentIds.push(body.client_message_id);
        return jsonResponse({
          ok: true,
          status: "persisted",
          client_message_id: body.client_message_id,
          durable_message_id: "durable-replay",
        }, 202);
      }
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("adopted-session"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: null,
      status: "ready",
      thread: emptyThread(),
    });

    await useRuntimeStore.getState().sendPrompt("hello");
    const persistedId = sentIds[0];
    expect(persistedId).toBeTruthy();
    expect(createKeys).toEqual([persistedId]);

    // A reloaded conversation replays the persisted request ID instead of minting a new one.
    useRuntimeStore.setState({
      activeSessionId: null,
      thread: emptyThread(),
      working: false,
      turnLifecycle: "settled",
    });
    await useRuntimeStore.getState().sendPrompt("hello", persistedId);
    expect(createKeys).toEqual([persistedId, persistedId]);
    useRuntimeStore.getState().disconnect();
  });
});
