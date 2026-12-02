import { afterEach, describe, expect, it, vi } from "vitest";

import { getClient } from "../client/pi-science-client";
import { queryClient } from "../client/query-client";
import { workspaceFiles } from "../workspace";
import { generations } from "./generations";
import { useRuntimeStore } from "./index";
import { mergeArtifactTurns, reconcileAfterConnectionLoss, reconcileAfterGap, reconcilePromptAfterLateStream, resyncCompletedHistory } from "./recovery";
import { FakeEventSource, installRuntimeTestEnvironment, jsonResponse, state, promptAcceptedResponse } from "./test-helpers";
import type { ThreadBlock } from "../../types/thread";


installRuntimeTestEnvironment();
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });


describe("runtime conversation recovery", () => {
  it("keeps a just-sent user message until the settled history snapshot contains it", async () => {
    const client = getClient();
    let includeNewPrompt = false;
    vi.spyOn(client, "getMessagesPage").mockImplementation(async () => ({
      messages: [
        { id: "older", role: "user" as const, content: [{ type: "text" as const, text: "older question" }] },
        ...(includeNewPrompt ? [{ id: "durable-new", role: "user" as const, client_message_id: "request-new", content: [{ type: "text" as const, text: "new question" }] }] : []),
      ],
      next_cursor: null,
      has_more: false,
      snapshot_version: "snapshot",
    }));
    vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    useRuntimeStore.setState({
      activeSessionId: "session-a", cwd: "/workspace", working: false,
      thread: { blocks: [
        { kind: "user", id: "older", text: "older question" },
        { kind: "user", id: "optimistic-new", client_message_id: "request-new", deliveryStatus: "pending", text: "new question" },
      ], index: { older: 0, "optimistic-new": 1 }, loaded: true },
    });

    await resyncCompletedHistory("session-a", "/workspace");
    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual(["older", "optimistic-new"]);

    includeNewPrompt = true;
    await resyncCompletedHistory("session-a", "/workspace");
    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual(["older", "durable-new"]);
  });

  it.each([
    ["settled-history resync", async () => resyncCompletedHistory("session-a", "/workspace")],
    ["connection recovery", async () => reconcileAfterConnectionLoss(
      getClient(),
      "session-a",
      "/workspace",
      generations.connection,
      generations.activity,
    )],
    ["stream-gap recovery", async () => reconcileAfterGap("session-a", "/workspace")],
  ])("drops %s results when the session changes during lineage probing", async (_name, runRecovery) => {
    let releaseProbe!: (page: {
      messages: Array<{ id: string; role: "user"; content: Array<{ type: "text"; text: string }> }>;
      next_cursor: null;
      has_more: false;
      snapshot_version: string;
    }) => void;
    const probe = new Promise<Parameters<typeof releaseProbe>[0]>((resolve) => { releaseProbe = resolve; });
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockImplementation(async (_sessionId, _cwd, options) => {
      if (options?.before) return probe;
      return {
        messages: [{ id: "a-new", role: "user", content: [{ type: "text", text: "A newest" }] }],
        next_cursor: "a-probe",
        has_more: true,
        snapshot_version: "snapshot-a",
      };
    });
    vi.spyOn(client, "getSessionState").mockResolvedValue(state("session-a"));
    vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    useRuntimeStore.setState({
      activeSessionId: "session-a",
      cwd: "/workspace",
      working: false,
      thread: {
        blocks: [{ kind: "user", id: "a-old", text: "A old" }],
        index: { "a-old": 0 },
        loaded: true,
      },
      historyCursor: "a-cursor",
      historyHasMore: true,
    });

    const recovering = runRecovery();
    await vi.waitFor(() => expect(client.getMessagesPage).toHaveBeenCalledTimes(2));
    ++generations.connection;
    ++generations.activity;
    useRuntimeStore.setState({
      activeSessionId: "session-b",
      thread: {
        blocks: [{ kind: "user", id: "b-only", text: "B" }],
        index: { "b-only": 0 },
        loaded: true,
      },
      historyCursor: "b-cursor",
      historyHasMore: false,
      status: "connecting",
    });
    releaseProbe({
      messages: [{ id: "a-old", role: "user", content: [{ type: "text", text: "A old" }] }],
      next_cursor: null,
      has_more: false,
      snapshot_version: "snapshot-a",
    });
    await recovering;

    expect(useRuntimeStore.getState().activeSessionId).toBe("session-b");
    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual(["b-only"]);
    expect(useRuntimeStore.getState().historyCursor).toBe("b-cursor");
    expect(useRuntimeStore.getState().status).toBe("connecting");
  });

  it("reruns gap recovery against a history page prepended while lineage probing is in flight", async () => {
    let releaseProbe!: (page: {
      messages: Array<{ id: string; role: "user"; content: Array<{ type: "text"; text: string }> }>;
      next_cursor: string | null;
      has_more: boolean;
      snapshot_version: string;
    }) => void;
    const probe = new Promise<Parameters<typeof releaseProbe>[0]>((resolve) => { releaseProbe = resolve; });
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockImplementation(async (_sessionId, _cwd, options) => {
      if (!options?.before) {
        return {
          messages: [{ id: "u20", role: "user", content: [{ type: "text", text: "newest" }] }],
          next_cursor: "recovery-probe",
          has_more: true,
          snapshot_version: "snapshot-new",
        };
      }
      if (options.before === "recovery-probe") return probe;
      if (options.before === "user-cursor") {
        return {
          messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "oldest" }] }],
          next_cursor: "older-cursor",
          has_more: true,
          snapshot_version: "snapshot-page",
        };
      }
      throw new Error(`Unexpected cursor: ${options.before}`);
    });
    vi.spyOn(client, "getSessionState").mockResolvedValue(state("session-a"));
    vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    useRuntimeStore.setState({
      activeSessionId: "session-a",
      cwd: "/workspace",
      status: "ready",
      thread: { blocks: [{ kind: "user", id: "u10", text: "loaded" }], index: { u10: 0 }, loaded: true },
      historyCursor: "user-cursor",
      historyHasMore: true,
      historyLoading: false,
    });

    const recovering = reconcileAfterGap("session-a", "/workspace");
    await vi.waitFor(() => expect(client.getMessagesPage).toHaveBeenCalledWith("session-a", "/workspace", { before: "recovery-probe" }));
    await useRuntimeStore.getState().loadOlderMessages();
    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual(["u1", "u10"]);

    releaseProbe({
      messages: [{ id: "u10", role: "user", content: [{ type: "text", text: "loaded" }] }],
      next_cursor: "user-cursor",
      has_more: true,
      snapshot_version: "snapshot-new",
    });
    await recovering;

    expect(useRuntimeStore.getState().thread.blocks.map((block) => block.id)).toEqual(["u1", "u10", "u20"]);
    expect(useRuntimeStore.getState().historyCursor).toBe("older-cursor");
  });

  it.each([
    "session not found in this workspace",
    "session is not active in this workspace",
    "session not active in this workspace",
  ])("recovers a missing session response (%s) to a ready blank conversation", async (message) => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) {
        return jsonResponse({ ok: false, error: message }, 404);
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "stale-session");

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBeNull();
    expect(current.thread.blocks).toHaveLength(0);
    expect(current.working).toBe(false);
    expect(current.status).toBe("ready");
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CLOSED);
  });

  it.each([
    "session not found in this workspace",
    "session is not active in this workspace",
    "session not active in this workspace",
  ])("clears the active session when SSE reports terminal missing-session error: %s", async (message) => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("stale-session"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "stale-session");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("error", {
      type: "error",
      sessionId: "stale-session",
      message,
      terminal: true,
    });

    expect(useRuntimeStore.getState().activeSessionId).toBeNull();
    expect(useRuntimeStore.getState().status).toBe("ready");
    expect(source.readyState).toBe(FakeEventSource.CLOSED);
  });

  it("clears a stale session when the prompt request itself returns not found", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/prompt")) {
        return jsonResponse({ ok: false, error: "session not found in this workspace" }, 404);
      }
      if (url.includes("/state")) {
        return jsonResponse({ ok: false, error: "session not found in this workspace" }, 404);
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: "stale-session", status: "ready" });

    await expect(useRuntimeStore.getState().sendPrompt("hello")).rejects.toThrow(
      "session not found in this workspace",
    );

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBeNull();
    expect(current.thread.blocks).toHaveLength(0);
    expect(current.status).toBe("ready");
  });

  it("settles stale working after a closed stream from the authoritative idle state", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let stateReads = 0;
    let messageReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        messageReads += 1;
        return jsonResponse({ messages: [] });
      }
      if (url.includes("/state")) {
        stateReads += 1;
        return jsonResponse(state("session-a", { is_streaming: stateReads === 1 }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState().working).toBe(true);
    // This is the transport's closed notification, not the store disconnect
    // action, so the listener must perform bounded authoritative recovery.
    useRuntimeStore.getState().client?.disconnect();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(messageReads).toBeGreaterThanOrEqual(2);
    expect(stateReads).toBeGreaterThanOrEqual(2);
  });

  it("settles a stale busy snapshot restored by a page refresh without another refresh", async () => {
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [
        { id: "user-1", role: "user", content: [{ type: "text", text: "question" }] },
        { id: "agent-1", role: "assistant", content: [{ type: "text", text: "already finished" }] },
      ] });
      if (url.includes("/state")) {
        stateReads += 1;
        // The initial refresh races a stale server-side state cache. No SSE
        // terminal event will follow because the turn has already completed.
        return jsonResponse(state("session-a", { is_streaming: stateReads === 1 }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState().working).toBe(true);

    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 4_000 });
    expect(stateReads).toBeGreaterThanOrEqual(2);
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "agent-1" }),
    );
  });

  it("repairs an open but silent old-session stream and restores the persisted reply", async () => {
    let stateReads = 0;
    let messageReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) {
        messageReads += 1;
        return jsonResponse({ messages: messageReads >= 2 ? [
          { id: "user-1", role: "user", content: [{ type: "text", text: "continue" }], timestamp: new Date(Date.now() - 60_000).toISOString() },
          { id: "agent-1", role: "assistant", content: [{ type: "text", text: "persisted reply" }], timestamp: new Date(Date.now() + 60_000).toISOString() },
        ] : [] });
      }
      if (url.includes("/state")) {
        stateReads += 1;
        // Initial activation is idle, the accepted prompt is busy for one
        // monitor round, then finishes without emitting anything to this SSE.
        return jsonResponse(state("session-a", { is_streaming: stateReads === 2 }));
      }
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].open();
    await useRuntimeStore.getState().sendPrompt("continue");
    expect(useRuntimeStore.getState().working).toBe(true);

    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 5_000 });
    expect(FakeEventSource.instances.length).toBeGreaterThan(1);
    await vi.waitFor(() => expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({
        kind: "agent",
        id: "agent-1",
        parts: expect.arrayContaining([expect.objectContaining({ text: "persisted reply" })]),
      }),
    ));
  });

  it("retries a failed reconnect state read before settling idle", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let stateReads = 0;
    let recoveryStateFailures = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) {
        stateReads += 1;
        if (stateReads === 2) {
          recoveryStateFailures += 1;
          return jsonResponse({ error: "temporary state failure" }, 503);
        }
        return jsonResponse(state("session-a", { is_streaming: stateReads === 1 }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState().working).toBe(true);
    const source = FakeEventSource.instances[0];
    source.readyState = FakeEventSource.CONNECTING;
    source.onerror?.({} as Event);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(recoveryStateFailures).toBe(1);
    expect(stateReads).toBeGreaterThanOrEqual(3);
  });

  it("does not clear working when every recovery state read fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) {
        stateReads += 1;
        if (stateReads > 1) return jsonResponse({ error: "state unavailable" }, 503);
        return jsonResponse(state("session-a", { is_streaming: true }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.readyState = FakeEventSource.CONNECTING;
    source.onerror?.({} as Event);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(useRuntimeStore.getState().status).toBe("error");
    expect(stateReads).toBe(5);
    expect(useRuntimeStore.getState().working).toBe(true);
  });

  it("uses state idle to settle a turn when operation.settled was missed", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [
        { id: "user-1", role: "user", content: [{ type: "text", text: "previous" }] },
        { id: "assistant-1", role: "assistant", content: [{ type: "text", text: "finished" }] },
      ] });
      if (url.includes("/state")) {
        stateReads += 1;
        return jsonResponse(state("session-a", { is_streaming: stateReads === 1 }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState().working).toBe(true);
    // No operation.settled is emitted. Reconnect recovery must use the persisted
    // messages plus the authoritative idle state instead.
    const source = FakeEventSource.instances[0];
    source.readyState = FakeEventSource.CONNECTING;
    source.onerror?.({} as Event);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "assistant-1" }),
    );
  });

  it("keeps working and rejects a prompt when reconnect state is explicitly busy", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.readyState = FakeEventSource.CONNECTING;
    source.onerror?.({} as Event);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useRuntimeStore.getState().status).toBe("ready");

    expect(useRuntimeStore.getState().working).toBe(true);
    await expect(useRuntimeStore.getState().sendPrompt("must not overlap")).rejects.toThrow(
      "The current conversation is still running",
    );
  });

  it("drops a stale connection recovery after switching sessions", async () => {
    let recovery = false;
    let releaseMessages!: (response: Response) => void;
    let releaseState!: (response: Response) => void;
    const delayedMessages = new Promise<Response>((resolve) => { releaseMessages = resolve; });
    const delayedState = new Promise<Response>((resolve) => { releaseState = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("session-a/messages")) return recovery ? delayedMessages : jsonResponse({ messages: [] });
      if (url.includes("session-a/state")) return recovery ? delayedState : jsonResponse(state("session-a"));
      if (url.includes("session-b/messages")) return jsonResponse({ messages: [] });
      if (url.includes("session-b/state")) return jsonResponse(state("session-b", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    recovery = true;
    const client = getClient();
    const staleConnectionGeneration = generations.connection;
    const staleActivityGeneration = generations.activity;
    const reconnecting = reconcileAfterConnectionLoss(
      client,
      "session-a",
      "/workspace",
      staleConnectionGeneration,
      staleActivityGeneration,
    );

    await useRuntimeStore.getState().connect("/workspace", "session-b");
    releaseMessages(jsonResponse({ messages: [] }));
    releaseState(jsonResponse(state("session-a")));
    await reconnecting;

    expect(useRuntimeStore.getState().activeSessionId).toBe("session-b");
    expect(useRuntimeStore.getState().working).toBe(true);
  });

  it("rebuilds conversation history when the durable SSE cursor has expired", async () => {
    let messageReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        messageReads += 1;
        return jsonResponse({ messages: messageReads === 1 ? [] : [{
          id: "assistant-snapshot",
          role: "assistant",
          content: [{ type: "text", text: "durable snapshot" }],
        }] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].emit("stream.gap", {
      type: "stream.gap", sessionId: "session-a",
    });

    await vi.waitFor(() => expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "assistant-snapshot" }),
    ));
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("keeps Send disabled after a gap when the backend is still busy", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        return jsonResponse({ messages: [{ id: "u", role: "user", content: [{ type: "text", text: "hi" }] }] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].open();
    expect(useRuntimeStore.getState().working).toBe(true);

    FakeEventSource.instances[0].emit("stream.gap", { type: "stream.gap", sessionId: "session-a" });
    await vi.waitFor(() => expect(useRuntimeStore.getState().status).toBe("ready"));

    // The authoritative state read reported the backend still streaming, so
    // working must stay true — Send must not be re-enabled mid-turn.
    expect(useRuntimeStore.getState().working).toBe(true);
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "user", text: "hi" }),
    );
  });

  it("automatically reruns a stale gap snapshot after new live activity arrives", async () => {
    let gapRead = false;
    let recoveryReads = 0;
    let releaseMessages: (() => void) | undefined;
    const delayedMessages = new Promise<Response>((resolve) => { releaseMessages = () => resolve(jsonResponse({ messages: [
      { id: "stale", role: "assistant", content: [{ type: "text", text: "stale" }] },
    ] })); });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        if (gapRead) {
          recoveryReads += 1;
          if (recoveryReads === 1) return delayedMessages;
          return jsonResponse({ messages: [
            { id: "authoritative", role: "assistant", content: [{ type: "text", text: "authoritative" }] },
          ] });
        }
        return jsonResponse({ messages: [] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    gapRead = true;
    const recovery = reconcileAfterGap("session-a", "/workspace");
    await vi.waitFor(() => expect(recoveryReads).toBe(1));
    ++generations.conversation;
    ++generations.activity;
    useRuntimeStore.setState({
      working: true,
      thread: {
        blocks: [{ kind: "agent", id: "live", parts: [{ id: "live", text: "live" }] }],
        index: { live: 0 },
        loaded: true,
      },
    });
    expect(reconcileAfterGap("session-a", "/workspace")).toBe(recovery);
    releaseMessages!();

    await recovery;
    expect(recoveryReads).toBe(2);
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "authoritative" }),
    );
    expect(useRuntimeStore.getState().thread.blocks).not.toContainEqual(expect.objectContaining({ id: "stale" }));
    expect(useRuntimeStore.getState().working).toBe(true);
  });

  it("coalesces repeated in-flight gap triggers into one additional round", async () => {
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let historyReads = 0;
    let concurrentReads = 0;
    let maxConcurrentReads = 0;
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockImplementation(async () => {
      historyReads += 1;
      concurrentReads += 1;
      maxConcurrentReads = Math.max(maxConcurrentReads, concurrentReads);
      if (historyReads === 1) await first;
      concurrentReads -= 1;
      return { messages: [], next_cursor: null, has_more: false, snapshot_version: `snapshot-${historyReads}` };
    });
    vi.spyOn(client, "getSessionState").mockResolvedValue(state("session-a"));
    vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    useRuntimeStore.setState({ activeSessionId: "session-a", cwd: "/workspace", status: "connecting" });

    const recovery = reconcileAfterGap("session-a", "/workspace");
    await vi.waitFor(() => expect(historyReads).toBe(1));
    expect(reconcileAfterGap("session-a", "/workspace")).toBe(recovery);
    expect(reconcileAfterGap("session-a", "/workspace")).toBe(recovery);
    expect(reconcileAfterGap("session-a", "/workspace")).toBe(recovery);
    releaseFirst();
    await recovery;

    expect(historyReads).toBe(2);
    expect(maxConcurrentReads).toBe(1);
  });

  it("aborts gap recovery without rerunning when the session was deleted", async () => {
    queryClient.clear();
    const client = getClient();
    const historyReads = vi.spyOn(client, "getMessagesPage").mockRejectedValue(
      new Error("session not found in this workspace"),
    );
    const stateReads = vi.spyOn(client, "getSessionState").mockRejectedValue(
      new Error("session not found in this workspace"),
    );
    vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    useRuntimeStore.setState({ activeSessionId: "session-a", cwd: "/workspace", status: "connecting" });

    await reconcileAfterGap("session-a", "/workspace");

    expect(historyReads).toHaveBeenCalledOnce();
    expect(stateReads).toHaveBeenCalledOnce();
    expect(useRuntimeStore.getState().activeSessionId).toBeNull();
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("refetches changed artifact metadata once without cancelling settled history", async () => {
    queryClient.clear();
    let releaseHistory!: (page: {
      messages: Array<{ id: string; role: "user" | "assistant"; content: Array<{ type: "text"; text: string }> }>;
      next_cursor: null;
      has_more: false;
      snapshot_version: string;
    }) => void;
    const history = new Promise<Parameters<typeof releaseHistory>[0]>((resolve) => { releaseHistory = resolve; });
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockReturnValue(history);
    const artifactReads = vi.spyOn(client, "getTurnArtifacts")
      .mockResolvedValueOnce({ turns: [{
        turn_id: "turn-1", session_id: "session-a", assistant_message_id: "agent-1", turn_ordinal: 1, ended_at: "", artifacts: [
          { path: "old.csv", kind: "table", mime: "text/csv", size: 1 },
        ],
      }] })
      .mockResolvedValueOnce({ turns: [{
        turn_id: "turn-1", session_id: "session-a", assistant_message_id: "agent-1", turn_ordinal: 1, ended_at: "", artifacts: [
          { path: "new.csv", kind: "table", mime: "text/csv", size: 2 },
        ],
      }] });
    useRuntimeStore.setState({
      activeSessionId: "session-a",
      cwd: "/workspace",
      working: false,
      sessionStats: null,
      thread: { blocks: [], index: {}, loaded: true },
    });

    const resync = resyncCompletedHistory("session-a", "/workspace");
    await vi.waitFor(() => expect(artifactReads).toHaveBeenCalledOnce());
    ++generations.presentationMetadata;
    useRuntimeStore.setState({
      sessionStats: { userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 } },
      thread: {
        blocks: [{ kind: "artifact-summary", id: "turn-artifacts-turn-1", turnId: "turn-1", assistantMessageId: "agent-1", turnOrdinal: 1, artifacts: [
          { path: "new.csv", kind: "table", mime: "text/csv", size: 2 },
        ] }],
        index: { "turn-artifacts-turn-1": 0 },
        loaded: true,
      },
    });
    releaseHistory({
      messages: [
        { id: "user-1", role: "user", content: [{ type: "text", text: "question" }] },
        { id: "agent-1", role: "assistant", content: [{ type: "text", text: "answer" }] },
      ],
      next_cursor: null,
      has_more: false,
      snapshot_version: "snapshot-1",
    });
    await resync;

    expect(artifactReads).toHaveBeenCalledTimes(2);
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({
      kind: "artifact-summary",
      artifacts: [expect.objectContaining({ path: "new.csv" })],
    }));
    expect(useRuntimeStore.getState().sessionStats?.tokens.total).toBe(15);
  });

  it("uses one artifact read when metadata is unchanged", async () => {
    queryClient.clear();
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockResolvedValue({
      messages: [{ id: "agent-1", role: "assistant", content: [{ type: "text", text: "answer" }] }],
      next_cursor: null,
      has_more: false,
      snapshot_version: "snapshot-1",
    });
    const artifactReads = vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    useRuntimeStore.setState({ activeSessionId: "session-a", cwd: "/workspace", working: false });

    await resyncCompletedHistory("session-a", "/workspace");

    expect(artifactReads).toHaveBeenCalledOnce();
  });

  it("commits history and preserves live artifacts when metadata refetch fails", async () => {
    queryClient.clear();
    let releaseHistory!: (page: {
      messages: Array<{ id: string; role: "assistant"; content: Array<{ type: "text"; text: string }> }>;
      next_cursor: null;
      has_more: false;
      snapshot_version: string;
    }) => void;
    const history = new Promise<Parameters<typeof releaseHistory>[0]>((resolve) => { releaseHistory = resolve; });
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockReturnValue(history);
    const artifactReads = vi.spyOn(client, "getTurnArtifacts")
      .mockResolvedValueOnce({ turns: [{
        turn_id: "turn-1", session_id: "session-a", assistant_message_id: "agent-1", turn_ordinal: 1, ended_at: "", artifacts: [
          { path: "old.csv", kind: "table", mime: "text/csv", size: 1 },
        ],
      }] })
      .mockRejectedValueOnce(new Error("metadata unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    useRuntimeStore.setState({ activeSessionId: "session-a", cwd: "/workspace", working: false });

    const resync = resyncCompletedHistory("session-a", "/workspace");
    await vi.waitFor(() => expect(artifactReads).toHaveBeenCalledOnce());
    ++generations.presentationMetadata;
    useRuntimeStore.setState({
      thread: {
        blocks: [{ kind: "artifact-summary", id: "turn-artifacts-turn-1", turnId: "turn-1", assistantMessageId: "agent-1", turnOrdinal: 1, artifacts: [
          { path: "live.csv", kind: "table", mime: "text/csv", size: 3 },
        ] }],
        index: { "turn-artifacts-turn-1": 0 },
        loaded: true,
      },
    });
    releaseHistory({
      messages: [{ id: "agent-1", role: "assistant", content: [{ type: "text", text: "answer" }] }],
      next_cursor: null,
      has_more: false,
      snapshot_version: "snapshot-1",
    });
    await resync;

    expect(artifactReads).toHaveBeenCalledTimes(2);
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({
      kind: "artifact-summary",
      artifacts: [expect.objectContaining({ path: "live.csv" })],
    }));
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({ id: "agent-1" }));
  });

  it("does not report ready when gap snapshot requests fail", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        reads += 1;
        if (reads > 1) return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse({ messages: [] });
      }
      if (url.includes("/state")) {
        if (reads > 1) return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse(state("session-a"));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    await reconcileAfterGap("session-a", "/workspace");
    expect(useRuntimeStore.getState().status).toBe("error");
    expect(reads).toBe(4);
  });

  it("keeps running and stays ready when a transport error is repaired by recovery", async () => {
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) {
        stateReads += 1;
        return jsonResponse(state("session-a", { is_streaming: stateReads > 1 }));
      }
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.open();
    await useRuntimeStore.getState().sendPrompt("keep running");

    source.readyState = FakeEventSource.CLOSED;
    source.onerror?.({} as Event);
    // While the repair runs the transport is recorded as failed, but the
    // foreground keeps the session usable instead of demoting it.
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, status: "ready", transportStatus: "error" });
    await vi.waitFor(() => expect(useRuntimeStore.getState().transportStatus).toBe("open"), { timeout: 5_000 });

    const current = useRuntimeStore.getState();
    expect(current.working).toBe(true);
    // The transport failure is reported inline, but the session is not
    // advertised as unusable: the authoritative reads the error triggered
    // succeeded, so the foreground never leaves ready.
    expect(current.status).toBe("ready");
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "status-line", text: "Conversation stream closed" }),
    );
  });

  it("settles a fast response that completed before the SSE stream opened", async () => {
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) {
        return jsonResponse({ messages: stateReads > 1 ? [
          { id: "user-fast", role: "user", content: [{ type: "text", text: "fast" }], timestamp: new Date(Date.now() - 60_000).toISOString() },
          { id: "agent-fast", role: "assistant", content: [{ type: "text", text: "done" }], timestamp: new Date(Date.now() + 60_000).toISOString() },
        ] : [] });
      }
      if (url.includes("/state")) {
        stateReads += 1;
        return jsonResponse(state("session-a"));
      }
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");

    await useRuntimeStore.getState().sendPrompt("fast");
    expect(FakeEventSource.instances[0].readyState).toBe(FakeEventSource.CONNECTING);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await Promise.resolve();

    const current = useRuntimeStore.getState();
    expect(current.working).toBe(false);
    expect(current.status).toBe("ready");
    expect(current.thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "agent-fast" }),
    );
  });

  it("replaces the thread with the settle-time snapshot without duplicating the live turn", async () => {
    let messagesReads = 0;
    let requestId = "";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) {
        messagesReads += 1;
        // Complete authoritative snapshot: JSONL ids that never match the live
        // block ids (user-<ts> / SSE partId).
        return jsonResponse({ messages: [
          { id: "user-durable", role: "user", client_message_id: requestId, content: [{ type: "text", text: "hello" }], timestamp: "2026-01-01T00:00:00Z" },
          { id: "agent-durable", role: "assistant", content: [{ type: "text", text: "world" }], timestamp: "2026-01-01T00:00:01Z" },
        ] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompt")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { client_message_id?: string };
        requestId = body.client_message_id ?? "";
        return promptAcceptedResponse(init);
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].open();

    await useRuntimeStore.getState().sendPrompt("hello");
    // Live turn: user block id is user-<ts>; agent block id is the SSE partId.
    FakeEventSource.instances.at(-1)!.emit("message.delta", { type: "message.delta", sessionId: "session-a", partId: "live-part", text: "world" });
    expect(useRuntimeStore.getState().thread.blocks.some((b) => b.kind === "user")).toBe(true);
    expect(useRuntimeStore.getState().thread.blocks.some((b) => b.kind === "agent" && (b as { parts?: Array<{ id: string }> }).parts?.some((p) => p.id === "live-part"))).toBe(true);

    FakeEventSource.instances.at(-1)!.emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-a" });
    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false));
    await vi.waitFor(() => {
      const ids = useRuntimeStore.getState().thread.blocks.map((b) => b.id);
      expect(ids).toEqual(["user-durable", "agent-durable"]);
    });

    const blocks = useRuntimeStore.getState().thread.blocks;
    // Exactly the snapshot content: one user + one agent, no live duplicates.
    expect(blocks.filter((b) => b.kind === "user").map((b) => b.id)).toEqual(["user-durable"]);
    expect(blocks.filter((b) => b.kind === "agent").map((b) => b.id)).toEqual(["agent-durable"]);
    expect(blocks.some((b) => (b as { parts?: Array<{ id: string }> }).parts?.some((p) => p.id === "live-part"))).toBe(false);
  });

  it("does not treat intermediate commentary as this turn's final reply", async () => {
    // The agent narrates, the runtime goes briefly idle, and the real answer
    // arrives later. Settling on the narration would drop the answer.
    let reads = 0;
    const promptAt = Date.now();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) {
        reads += 1;
        return jsonResponse({ messages: reads < 4 ? [
          { id: "user-1", role: "user", content: [{ type: "text", text: "svg" }], timestamp: new Date(promptAt - 1_000).toISOString() },
          {
            id: "agent-commentary", role: "assistant", presentationRole: "intermediate",
            content: [{ type: "text", text: "Let me sketch the pelican first." }],
            timestamp: new Date(promptAt + 1_000).toISOString(),
          },
        ] : [
          { id: "user-1", role: "user", content: [{ type: "text", text: "svg" }], timestamp: new Date(promptAt - 1_000).toISOString() },
          {
            id: "agent-commentary", role: "assistant", presentationRole: "intermediate",
            content: [{ type: "text", text: "Let me sketch the pelican first." }],
            timestamp: new Date(promptAt + 1_000).toISOString(),
          },
          {
            id: "agent-final", role: "assistant", presentationRole: "final",
            content: [{ type: "text", text: "<svg/>" }],
            timestamp: new Date(promptAt + 3_000).toISOString(),
          },
        ] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    await useRuntimeStore.getState().sendPrompt("svg");

    // Idle + an intermediate message after the prompt: still unconfirmed.
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(useRuntimeStore.getState().working).toBe(true);

    // The final answer confirms the reply and settles the turn.
    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 5_000 });
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "agent-final" }),
    );
  });

  it("settles on an explicitly final assistant message after an idle runtime", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [
        { id: "user-1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: new Date(Date.now() - 60_000).toISOString() },
        { id: "agent-final", role: "assistant", presentationRole: "final", content: [{ type: "text", text: "hello" }], timestamp: new Date(Date.now() + 1_000).toISOString() },
      ] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    await useRuntimeStore.getState().sendPrompt("hi");

    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 5_000 });
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("settles on a legacy assistant reply that carries no presentation role", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [
        { id: "user-1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: new Date(Date.now() - 60_000).toISOString() },
        { id: "agent-legacy", role: "assistant", content: [{ type: "text", text: "legacy reply" }], timestamp: new Date(Date.now() + 1_000).toISOString() },
      ] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    await useRuntimeStore.getState().sendPrompt("hi");

    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 5_000 });
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "agent-legacy" }),
    );
  });

  it("keeps monitoring when the runtime is idle but this turn has no reply yet", async () => {
    let reads = 0;
    const oldMessages = () => [
      { id: "user-old", role: "user", content: [{ type: "text", text: "previous" }], timestamp: new Date(Date.now() - 7_200_000).toISOString() },
      { id: "agent-old", role: "assistant", content: [{ type: "text", text: "old reply" }], timestamp: new Date(Date.now() - 7_200_000 + 1_000).toISOString() },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) {
        reads += 1;
        // History already contains an OLD assistant message; the late reply
        // only appears once reads >= 3 (after the monitor's first idle check).
        return jsonResponse({ messages: reads >= 3 ? [...oldMessages(), {
          id: "agent-new", role: "assistant", content: [{ type: "text", text: "late reply" }], timestamp: new Date(Date.now() + 60_000).toISOString(),
        }] : oldMessages() });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    await useRuntimeStore.getState().sendPrompt("late stream");

    // Old-history assistant + idle runtime must NOT settle the monitor: the
    // reply belongs to a previous turn, so Send stays disabled.
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(useRuntimeStore.getState().working).toBe(true);

    // Once the reply for THIS turn lands in the persisted history, the
    // monitor settles and resyncs the conversation.
    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 5_000 });
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "agent-new" }),
    );
  });

  it("settles when a reply written after the prompt is already visible", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) {
        reads += 1;
        return jsonResponse({ messages: reads > 1 ? [
          { id: "user-1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: new Date(Date.now() - 60_000).toISOString() },
          { id: "agent-1", role: "assistant", content: [{ type: "text", text: "done" }], timestamp: new Date(Date.now() + 60_000).toISOString() },
        ] : [] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    await useRuntimeStore.getState().sendPrompt("hi");

    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 4_000 });
    expect(useRuntimeStore.getState().status).toBe("ready");
    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "agent", id: "agent-1" }),
    );
  });

  it("keeps monitoring with a baseline when the latest assistant message has no timestamp (idle cap settles)", async () => {
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        // The latest assistant message carries no parseable timestamp: it
        // cannot be attributed to this turn, so the baseline path must NOT
        // settle — monitoring continues until the idle cap.
        return jsonResponse({ messages: [
          { id: "user-1", role: "user", content: [{ type: "text", text: "hi" }], timestamp: new Date(Date.now() - 60_000).toISOString() },
          { id: "agent-nots", role: "assistant", content: [{ type: "text", text: "no timestamp" }] },
        ] });
      }
      if (url.includes("/state")) {
        stateReads += 1;
        return jsonResponse(state("session-a"));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-a",
      working: true,
      status: "connecting",
      thread: { blocks: [], index: {}, loaded: false },
    });
    const monitorGeneration = generations.promptMonitor;
    // Baseline IS provided, but the assistant message has no timestamp →
    // reply unconfirmed → the monitor must keep polling (no early settle).
    void reconcilePromptAfterLateStream(getClient(), "session-a", "/workspace", monitorGeneration, Date.now(), 3);

    // Well past several REST rounds the monitor is still polling.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(useRuntimeStore.getState().working).toBe(true);
    expect(stateReads).toBeGreaterThan(0);

    // The idle cap (3 idle rounds) eventually settles the monitor.
    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 10_000 });
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("settles via the idle cap when no reply can be confirmed (no baseline, no timestamps)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        // Assistant message without a parseable timestamp: cannot be
        // attributed to this turn — conservative path keeps monitoring.
        return jsonResponse({ messages: [{ id: "old-a", role: "assistant", content: [{ type: "text", text: "old" }] }] });
      }
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    useRuntimeStore.setState({
      cwd: "/workspace",
      activeSessionId: "session-a",
      working: true,
      status: "connecting",
      thread: { blocks: [], index: {}, loaded: false },
    });
    const monitorGeneration = generations.promptMonitor;
    void reconcilePromptAfterLateStream(getClient(), "session-a", "/workspace", monitorGeneration, undefined, 2);

    await vi.waitFor(() => expect(useRuntimeStore.getState().working).toBe(false), { timeout: 5_000 });
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("marks workspace files changed once when recovery confirms an idle runtime", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const invalidateSpy = vi.spyOn(workspaceFiles, "invalidate");
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) {
        stateReads += 1;
        // First read is busy (the turn may still be running), later ones idle.
        return jsonResponse(state("session-a", { is_streaming: stateReads === 1 }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    expect(useRuntimeStore.getState().working).toBe(true);
    useRuntimeStore.getState().client?.disconnect();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(useRuntimeStore.getState().fileRevision).toBe(1);
    expect(invalidateSpy).toHaveBeenCalled();
    // A second pass over the same idle confirmation must not bump again.
    await vi.advanceTimersByTimeAsync(50);
    expect(useRuntimeStore.getState().fileRevision).toBe(1);
    invalidateSpy.mockRestore();
  });
});

describe("mergeArtifactTurns", () => {
  const turn = (overrides: Record<string, unknown>) => ({
    turn_id: "t1",
    session_id: "s",
    assistant_message_id: null,
    turn_ordinal: 3,
    ended_at: "",
    artifacts: [{ path: "a.csv", kind: "table", mime: "text/csv", size: 1 }],
    ...overrides,
  }) as never;

  it("keeps the persisted turn end time when the live copy has none", () => {
    // The live copy is rebuilt from the rendered block, which carries no turn
    // end time. Without the persisted value the strip has no anchor left —
    // there is no assistant message id and the turn id is opaque — so a partial
    // history window drops it instead of placing it.
    const merged = mergeArtifactTurns(
      [turn({ ended_at: "2026-01-01T00:00:10Z" })],
      [turn({ turn_ordinal: 4 })],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ turn_ordinal: 4, ended_at: "2026-01-01T00:00:10Z" });
  });

  it("lets a live copy with its own turn end time replace the persisted one", () => {
    const merged = mergeArtifactTurns(
      [turn({ ended_at: "2026-01-01T00:00:10Z" })],
      [turn({ ended_at: "2026-01-01T00:00:20Z" })],
    );
    expect(merged[0]).toMatchObject({ ended_at: "2026-01-01T00:00:20Z" });
  });

  it("adds a live turn that has no persisted record yet", () => {
    const merged = mergeArtifactTurns(
      [turn({ turn_id: "t1", ended_at: "2026-01-01T00:00:10Z" })],
      [turn({ turn_id: "t2" })],
    );
    expect(merged.map((entry) => entry.turn_id)).toEqual(["t1", "t2"]);
  });
});

describe("gap recovery with a lagging history flush", () => {
  it("keeps live thread content when the snapshot is still empty", async () => {
    queryClient.clear();
    const client = getClient();
    vi.spyOn(client, "getMessagesPage").mockResolvedValue({
      messages: [], next_cursor: null, has_more: false, snapshot_version: "v1",
    });
    vi.spyOn(client, "getSessionState").mockResolvedValue(state("session-a"));
    vi.spyOn(client, "getTurnArtifacts").mockResolvedValue({ turns: [] });
    const optimistic: ThreadBlock = { kind: "user", id: "user-request", text: "make SVG", client_message_id: "request" };
    useRuntimeStore.setState({
      activeSessionId: "session-a",
      cwd: "/workspace",
      status: "connecting",
      thread: { blocks: [optimistic], index: { "user-request": 0 }, loaded: true },
    });

    await reconcileAfterGap("session-a", "/workspace");

    const after = useRuntimeStore.getState();
    expect(after.thread.blocks.map((block) => block.id)).toEqual(["user-request"]);
    expect(after.status).not.toBe("error");
  });
});
