import { afterEach, describe, expect, it, vi } from "vitest";

import { useRuntimeStore } from "./index";
import { FakeEventSource, installRuntimeTestEnvironment, jsonResponse, state, promptAcceptedResponse } from "./test-helpers";
import * as fileRevision from "./file-revision";


installRuntimeTestEnvironment();
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });


describe("runtime event subscription", () => {
  it("keeps the reply active after compaction until the run actually settles", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-compaction", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-compaction");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("operation.started", { type: "operation.started", sessionId: "session-compaction", turnId: "t1" });
    source.emit("compaction.progress", { type: "compaction.progress", sessionId: "session-compaction", status: "start" });
    source.emit("compaction.progress", { type: "compaction.progress", sessionId: "session-compaction", status: "end" });
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, turnLifecycle: "active" });
    source.emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-compaction" });
    expect(useRuntimeStore.getState()).toMatchObject({ working: false, turnLifecycle: "settled" });
  });

  it("renders named message.reasoning.delta events delivered through the SSE transport", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-thinking"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-thinking");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("message.reasoning.delta", {
      type: "message.reasoning.delta",
      sessionId: "session-thinking",
      turnId: "turn-1",
      partId: "thinking-1",
      text: "Inspecting the evidence",
      revision: 1,
    }, "epoch-1:1");

    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({
      kind: "thinking",
      parts: [expect.objectContaining({ text: "Inspecting the evidence" })],
    }));
    expect(useRuntimeStore.getState()).toMatchObject({ working: true, turnLifecycle: "active" });
    source.emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-thinking" });
  });

  it("settles a live turn whose event stream goes silent while the runtime is idle", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/messages")) return jsonResponse({ messages: [] });
        if (url.includes("/state")) return jsonResponse(state("session-a"));
        if (url.startsWith("/api/sessions?")) return jsonResponse([]);
        throw new Error(`Unexpected request: ${url}`);
      }));

      await useRuntimeStore.getState().connect("/workspace", "session-a");
      const source = FakeEventSource.instances[0];
      source.open();
      source.emit("operation.started", { type: "operation.started", sessionId: "session-a", turnId: "turn-1", runId: "run-1" });
      expect(useRuntimeStore.getState().turnLifecycle).toBe("active");

      // Silence past the watchdog threshold: one cursor-preserving reconnect,
      // then the authoritative idle probe settles the turn.
      await vi.advanceTimersByTimeAsync(26_000);
      const current = useRuntimeStore.getState();
      expect(current.working).toBe(false);
      expect(current.turnLifecycle).toBe("settled");
      expect(current.status).toBe("ready");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a terminal runtime error and settles the active turn", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a", { is_streaming: true }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("error", {
      type: "error",
      sessionId: "session-a",
      message: "OpenAI API error (401): Invalid API key",
      terminal: true,
    });

    const current = useRuntimeStore.getState();
    expect(current.activeSessionId).toBe("session-a");
    expect(current.working).toBe(false);
    expect(current.status).toBe("error");
    expect(current.thread.blocks).toContainEqual(expect.objectContaining({
      kind: "status-line",
      level: "error",
      text: expect.stringContaining("Invalid API key"),
    }));
    expect(source.readyState).toBe(FakeEventSource.CLOSED);
  });

  it("retries a failed transport state probe before settling an idle turn", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let stateReads = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) {
        stateReads += 1;
        if (stateReads === 2) return jsonResponse({ error: "state unavailable" }, 503);
        return jsonResponse(state("session-a", { is_streaming: stateReads === 1 }));
      }
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.readyState = FakeEventSource.CLOSED;
    source.onerror?.({} as Event);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(stateReads).toBeGreaterThanOrEqual(3);
  });

  it("bounded optimistic retry recovers a session that never materializes on disk", async () => {
    const { optimisticSessionIds } = await import("./sessions");
    optimisticSessionIds.add("optimistic-ghost");
    try {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/messages")) return jsonResponse({ messages: [] });
        if (url.includes("/state")) return jsonResponse(state("optimistic-ghost"));
        if (url.startsWith("/api/sessions?")) return jsonResponse([]);
        throw new Error(`Unexpected request: ${url}`);
      }));
      await useRuntimeStore.getState().connect("/workspace", "optimistic-ghost");
      const source = FakeEventSource.instances[0];
      source.open();

      const emitNotFound = () => source.emit("error", {
        type: "error",
        sessionId: "optimistic-ghost",
        message: "session not found in this workspace",
        terminal: true,
      });

      // First not-found: optimistic retry scheduled (connect count grows).
      emitNotFound();
      expect(useRuntimeStore.getState().status).toBe("connecting");
      await new Promise((resolve) => setTimeout(resolve, 850));
      const afterFirst = FakeEventSource.instances.length;
      expect(afterFirst).toBeGreaterThanOrEqual(2);

      // Second not-found: retry again (cap = 2).
      FakeEventSource.instances.at(-1)!.emit("error", {
        type: "error",
        sessionId: "optimistic-ghost",
        message: "session not found in this workspace",
        terminal: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 850));
      const afterSecond = FakeEventSource.instances.length;
      expect(afterSecond).toBeGreaterThan(afterFirst);

      // Third not-found: cap exhausted — recovery runs, no further connects.
      FakeEventSource.instances.at(-1)!.emit("error", {
        type: "error",
        sessionId: "optimistic-ghost",
        message: "session not found in this workspace",
        terminal: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 850));
      const afterThird = FakeEventSource.instances.length;
      expect(afterThird).toBe(afterSecond);
      expect(useRuntimeStore.getState().activeSessionId).toBeNull();
      expect(optimisticSessionIds.has("optimistic-ghost")).toBe(false);
    } finally {
      optimisticSessionIds.delete("optimistic-ghost");
    }
  });

  it("shows work immediately, handles extension questions, and settles on idle", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      if (url.includes("/interactions/")) return jsonResponse({ ok: true });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.open();

    const sending = useRuntimeStore.getState().sendPrompt("research this");
    expect(useRuntimeStore.getState().working).toBe(true);
    await sending;
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-a",
      requestId: "question-1",
      method: "select",
      title: "Choose scope",
      options: ["A", "B"],
    });
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("question-1");

    const firstResponse = useRuntimeStore.getState().respondToInteraction({ value: "B" });
    const duplicateResponse = useRuntimeStore.getState().respondToInteraction({ value: "A" });
    await Promise.all([firstResponse, duplicateResponse]);
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/interactions/question-1"))).toHaveLength(1);
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
    expect(useRuntimeStore.getState().turnLifecycle).toBe("active");
    source.emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-a" });
    expect(useRuntimeStore.getState().working).toBe(false);
    expect(useRuntimeStore.getState().status).toBe("ready");
  });

  it("keeps locale-neutral presentation keys on the pending interaction", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-presentation"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-presentation");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-presentation",
      requestId: "permission-presentation",
      method: "confirm",
      kind: "permission",
      title: "Allow echo: echo?",
      message: "Arguments: {}",
      presentation: {
        titleKey: "interaction.mcpPermission.title",
        titleParams: { connector: "echo", tool: "echo" },
        messageKey: "interaction.mcpPermission.arguments",
        messageParams: { preview: "{}" },
        optionLabelKeys: { allow: "interaction.networkApproval.alwaysAllow" },
      },
    });
    expect(useRuntimeStore.getState().pendingInteraction?.presentation).toEqual({
      titleKey: "interaction.mcpPermission.title",
      titleParams: { connector: "echo", tool: "echo" },
      messageKey: "interaction.mcpPermission.arguments",
      messageParams: { preview: "{}" },
      optionLabelKeys: { allow: "interaction.networkApproval.alwaysAllow" },
    });
  });

  it("queues parallel approvals and advances after both POST and SSE resolution", async () => {
    let finishResponse: (() => void) | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/interactions/permission-2")) {
        await new Promise<void>((resolve) => { finishResponse = resolve; });
        return jsonResponse({ ok: true });
      }
      if (url.includes("/interactions/")) return jsonResponse({ ok: true });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.open();
    const request = (id: number) => source.emit("interaction.requested", {
      type: "interaction.requested", sessionId: "session-a",
      requestId: `permission-${id}`, method: "confirm", kind: "permission", title: `Tool ${id}`,
    });
    request(1);
    request(2);
    request(3);
    source.emit("tool.completed", { type: "tool.completed", sessionId: "session-a", callId: "other-call", tool: "bash", status: "done" });
    expect(useRuntimeStore.getState().turnLifecycle).toBe("waiting");
    request(2); // A replay must not add another card or replace the visible one.
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("permission-1");
    expect(useRuntimeStore.getState().pendingInteractionQueue.map((item) => item.requestId))
      .toEqual(["permission-2", "permission-3"]);

    await useRuntimeStore.getState().respondToInteraction({ confirmed: true });
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("permission-2");
    expect(useRuntimeStore.getState().turnLifecycle).toBe("waiting");
    source.emit("interaction.resolved", { type: "interaction.resolved", requestId: "permission-1" });
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("permission-2");

    const responding = useRuntimeStore.getState().respondToInteraction({ confirmed: false });
    source.emit("interaction.resolved", { type: "interaction.resolved", requestId: "permission-2" });
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("permission-3");
    finishResponse!();
    await responding;
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("permission-3");
    await useRuntimeStore.getState().respondToInteraction({ confirmed: true });
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
    expect(useRuntimeStore.getState().pendingInteractionQueue).toEqual([]);
    expect(useRuntimeStore.getState().turnLifecycle).toBe("active");
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/interactions/")))
      .toHaveLength(3);
  });

  it("keeps every approval available after a failed response and clears them on disconnect", async () => {
    let failResponse = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/interactions/")) {
        return failResponse ? jsonResponse({ error: "Temporary failure" }, 500) : jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.open();
    for (const requestId of ["first", "second", "third"]) {
      source.emit("interaction.requested", { type: "interaction.requested", requestId, method: "confirm" });
    }
    await expect(useRuntimeStore.getState().respondToInteraction({ confirmed: true })).rejects.toThrow();
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("first");
    expect(useRuntimeStore.getState().pendingInteractionQueue.map((item) => item.requestId))
      .toEqual(["second", "third"]);
    failResponse = false;
    await useRuntimeStore.getState().respondToInteraction({ confirmed: true });
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("second");
    useRuntimeStore.getState().disconnect();
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
    expect(useRuntimeStore.getState().pendingInteractionQueue).toEqual([]);
  });

  it("removes queued approvals resolved elsewhere and clears the queue when a turn stops", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.open();
    for (const requestId of ["first", "second", "third"]) {
      source.emit("interaction.requested", { type: "interaction.requested", requestId, method: "confirm" });
    }
    source.emit("interaction.resolved", { type: "interaction.resolved", requestId: "second" });
    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("first");
    expect(useRuntimeStore.getState().pendingInteractionQueue.map((item) => item.requestId)).toEqual(["third"]);
    source.emit("operation.settled", { type: "operation.settled", sessionId: "session-a", status: "aborted" });
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
    expect(useRuntimeStore.getState().pendingInteractionQueue).toEqual([]);
  });

  it("uses explicit permission semantics from the product protocol", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-permission"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-permission");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-permission",
      requestId: "permission-1",
      method: "confirm",
      title: "Install scipy",
      operation: "Install scipy 1.17",
      scope: "Project environment",
      effect: "Creates a new revision",
      kind: "permission",
    });

    expect(useRuntimeStore.getState().pendingInteraction).toMatchObject({
      requestId: "permission-1",
      kind: "permission",
      operation: "Install scipy 1.17",
      scope: "Project environment",
      effect: "Creates a new revision",
    });
  });

  it("routes a typed MCP approval select to the permission interaction", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-mcp-permission"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-mcp-permission");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-mcp-permission",
      requestId: "mcp-permission-1",
      kind: "permission",
      method: "select",
      title: "MCP: papers wants to run search",
      options: ["Allow once", "Allow for session", "Deny"],
    });

    expect(useRuntimeStore.getState().pendingInteraction).toMatchObject({
      requestId: "mcp-permission-1",
      kind: "permission",
      method: "select",
      options: ["Allow once", "Allow for session", "Deny"],
    });
  });

  it("marks a running questionnaire interaction resolved immediately after response", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-questionnaire"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/interactions/")) return jsonResponse({ ok: true });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-questionnaire");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("tool.updated", {
      type: "tool.updated",
      sessionId: "session-questionnaire",
      turnId: "turn-q1",
      callId: "call-q1",
      itemId: "call-q1",
      tool: "ask_user_question",
      status: "running",
    });
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-questionnaire",
      requestId: "request-q1",
      method: "input",
      title: "Questionnaire",
      questionnaire: true,
      toolCallId: "call-q1",
    });

    expect(useRuntimeStore.getState().turnLifecycle).toBe("waiting");
    await useRuntimeStore.getState().respondToInteraction({ value: "answer" });

    const interaction = useRuntimeStore.getState().thread.blocks.find((block) => block.kind === "tool");
    expect(interaction).toMatchObject({ tool: "ask_user_question", status: "running", interactionResolved: true });
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
    expect(useRuntimeStore.getState().turnLifecycle).toBe("active");
  });

  it("keeps the resume cursor at the contiguous waterline after projecting a sequence-gap event", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-gap"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-gap");
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("operation.started", {
      schemaVersion: 3,
      sessionId: "session-gap",
      streamEpoch: "epoch-1",
      eventId: "epoch-1:1",
      seq: 1,
      turnId: "turn-1",
      runId: "run-1",
      type: "operation.started",
      payload: {},
    }, "epoch-1:1");
    source.emit("message.delta", {
      schemaVersion: 3,
      sessionId: "session-gap",
      streamEpoch: "epoch-1",
      eventId: "epoch-1:3",
      seq: 3,
      turnId: "turn-1",
      runId: "run-1",
      itemId: "answer-1",
      type: "message.delta",
      payload: { partId: "answer-1", phase: "final_answer", baseRevision: 0, revision: 1, text: "visible" },
    }, "epoch-1:3");

    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(expect.objectContaining({
      kind: "agent",
      parts: [{ id: "answer-1", text: "visible" }],
    }));

    useRuntimeStore.getState().disconnect();
    await useRuntimeStore.getState().connect("/workspace", "session-gap");
    expect(FakeEventSource.instances[1].url).toContain("lastEventId=epoch-1%3A1");
    expect(FakeEventSource.instances[1].url).not.toContain("epoch-1%3A3");
  });

  it("routes the structured questionnaire request through the browser bridge", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-questionnaire"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/interactions/")) return jsonResponse({ ok: true });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-questionnaire");
    const source = FakeEventSource.instances[0];
    source.open();

    source.emit("questionnaire.asked", {
      type: "questionnaire.asked",
      sessionId: "session-questionnaire",
      toolCallId: "call-q1",
      questions: [{
        question: "Which mode?",
        header: "Mode",
        multiSelect: false,
        options: [{ label: "Fast", description: "Low latency", preview: "**fast**" }, { label: "Safe", description: "Conservative" }],
      }],
    });
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-questionnaire",
      requestId: "request-q1",
      method: "input",
      title: "Questionnaire",
      questionnaire: true,
      toolCallId: "call-q1",
    });

    expect(useRuntimeStore.getState().pendingQuestionnaire?.questions[0]?.options[0]?.preview).toBe("**fast**");
    expect(useRuntimeStore.getState().pendingInteraction).toMatchObject({ questionnaire: true, requestId: "request-q1" });

    await useRuntimeStore.getState().respondToInteraction({ value: JSON.stringify({ cancelled: false, answers: [{ questionIndex: 0, kind: "option", answer: "Fast" }] }) });
    const interactionCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/interactions/"));
    expect(JSON.parse(String(interactionCall?.[1]?.body))).toMatchObject({ value: expect.stringContaining('"Fast"') });

    source.emit("questionnaire.finished", { type: "questionnaire.finished", sessionId: "session-questionnaire", toolCallId: "call-q1" });
    expect(useRuntimeStore.getState().pendingQuestionnaire).toBeNull();
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
  });

  it("clears an unresolved interaction when the runtime settles successfully", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    const source = FakeEventSource.instances[0];
    source.emit("interaction.requested", {
      type: "interaction.requested",
      sessionId: "session-a",
      requestId: "question-1",
      method: "input",
      title: "Question",
    });

    expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("question-1");
    source.emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-a" });
    expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
  });

  it("keeps a locally rendered command when an extension handles it without an agent turn", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/prompts?")) return promptAcceptedResponse(init);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");

    await useRuntimeStore.getState().sendPrompt("/handled-command");
    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
      handledWithoutTurn: true,
    });
    await Promise.resolve();

    expect(useRuntimeStore.getState().thread.blocks).toContainEqual(
      expect.objectContaining({ kind: "user", text: "/handled-command" }),
    );
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/messages"))).toHaveLength(1);
  });

  it("increments the file revision when an agent turn settles", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");

    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
    });

    expect(useRuntimeStore.getState().fileRevision).toBe(1);
  });

  it("client generateSessionTitle path works", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/title")) return jsonResponse({ ok: true, title: "单细胞数据 QC 分析" });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { createClient } = await import("../client/pi-science-client");
    const result = await createClient("").generateSessionTitle("session-a", "/workspace", false);
    expect(result).toEqual({ status: "applied", title: "单细胞数据 QC 分析" });
  });

  it("generates an AI title on settle and applies it to the sidebar name", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/title")) return jsonResponse({ ok: true, title: "单细胞数据 QC 分析" });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].emit("operation.started", { type: "operation.started", sessionId: "session-a" });
    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
    });

    await vi.waitFor(() => {
      const calls = fetchMock.mock.calls.map(([input]) => String(input));
      expect(calls.some((url) => url.includes("/title"))).toBe(true);
    });
    await vi.waitFor(() => {
      const names = JSON.parse(localStorage.getItem("pi-science.session-names") ?? "{}") as Record<string, string>;
      expect(Object.values(names)).toContain("单细胞数据 QC 分析");
      expect(JSON.parse(localStorage.getItem("pi-science.session-names-ai") ?? "{}")).toMatchObject({
        "/workspace\u0000session-a": true,
      });
    });
  });

  it("skips the title request when the session is already marked AI-titled", async () => {
    localStorage.setItem(
      "pi-science.session-names-ai",
      JSON.stringify({ "/workspace\u0000session-a": true }),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].emit("operation.started", { type: "operation.started", sessionId: "session-a" });
    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
    });

    await vi.waitFor(() => {
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("/title"), expect.anything());
    });
  });

  it("records an attempt marker when title generation fails", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/title")) throw new Error("provider down");
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].emit("operation.started", { type: "operation.started", sessionId: "session-a" });
    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
    });

    await vi.waitFor(() => {
      const attempts = JSON.parse(localStorage.getItem("pi-science.session-names-ai-attempted") ?? "{}") as Record<string, number>;
      expect(attempts["/workspace\u0000session-a"]).toBeGreaterThan(0);
    });
  });

  it("skips the title request within the retry window after a failed attempt", async () => {
    localStorage.setItem(
      "pi-science.session-names-ai-attempted",
      JSON.stringify({ "/workspace\u0000session-a": Date.now() }),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].emit("operation.started", { type: "operation.started", sessionId: "session-a" });
    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
    });

    await vi.waitFor(() => {
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("/title"), expect.anything());
    });
  });

  it("silently ignores a failing title request and keeps the derived name", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      if (url.includes("/title")) return jsonResponse({ ok: false, error: "boom" }, 500);
      throw new Error(`Unexpected request: ${url}`);
    }));
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    FakeEventSource.instances[0].emit("operation.started", { type: "operation.started", sessionId: "session-a" });
    FakeEventSource.instances[0].emit("operation.settled", {
      type: "operation.settled", status: "completed",
      sessionId: "session-a",
    });

    // Wait a tick for the async title path, then assert nothing was stored.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(localStorage.getItem("pi-science.session-names-ai")).toBeNull();
    expect(JSON.parse(localStorage.getItem("pi-science.session-names") ?? "{}")).toEqual({});
  });

  it("refreshes the workspace file tree exactly once per settled turn", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-a", { is_streaming: false }));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));
    const mark = vi.spyOn(fileRevision, "markWorkspaceFilesChanged");
    await useRuntimeStore.getState().connect("/workspace", "session-a");
    mark.mockClear();
    const source = FakeEventSource.instances[0];
    source.open();
    source.emit("operation.started", { type: "operation.started", sessionId: "session-a" });
    // The backend normalizes operation.settled into operation.settled; that single
    // event must bump the tree revision exactly once.
    source.emit("operation.settled", { type: "operation.settled", status: "completed", sessionId: "session-a" });
    // The server publishes turn.artifacts from the settled observer; the
    // listener must NOT bump the tree revision a second time.
    source.emit("turn.artifacts", { type: "turn.artifacts", sessionId: "session-a", turnId: "t1", artifacts: [] });
    await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
  });

  it("ignores session.stats events from non-active sessions and applies active ones", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) return jsonResponse({ messages: [] });
      if (url.includes("/state")) return jsonResponse(state("session-b"));
      if (url.startsWith("/api/sessions?")) return jsonResponse([]);
      throw new Error(`Unexpected request: ${url}`);
    }));

    await useRuntimeStore.getState().connect("/workspace", "session-b");
    const source = FakeEventSource.instances[0];
    source.open();

    const baseline = {
      userMessages: 4,
      assistantMessages: 5,
      toolCalls: 9,
      toolResults: 8,
      totalMessages: 18,
      tokens: { input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, total: 105000 },
    };
    useRuntimeStore.setState({ sessionStats: baseline });

    // A late stats event from a session the user already left must not
    // overwrite the active session's numbers.
    source.emit("session.stats", {
      type: "session.stats",
      sessionId: "session-a",
      stats: { ...baseline, userMessages: 99 },
    });
    expect(useRuntimeStore.getState().sessionStats).toEqual(baseline);

    // The active session's stats event replaces the baseline.
    const next = { ...baseline, userMessages: 5, toolCalls: 11, tokens: { ...baseline.tokens, output: 12000 } };
    source.emit("session.stats", { type: "session.stats", sessionId: "session-b", stats: next });
    expect(useRuntimeStore.getState().sessionStats).toEqual(next);
  });
});

it("forwards approval events from the server stream without changing task activity", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages")) return jsonResponse({ messages: [] });
    if (url.includes("/state")) return jsonResponse(state("approval-session"));
    return jsonResponse([]);
  }));
  await useRuntimeStore.getState().connect("/workspace", "approval-session");
  const received = vi.fn(); window.addEventListener("pi-science-approval-mode-changed", received);
  try {
    const source = FakeEventSource.instances[0]; source.open();
    source.emit("approval.mode.changed", { type: "approval.mode.changed", sessionId: "approval-session", mode: "auto", revision: 2 });
    expect(received).toHaveBeenCalledTimes(1);
    expect(received.mock.calls[0][0].detail).toMatchObject({ cwd: "/workspace", mode: "auto", revision: 2 });
    expect(useRuntimeStore.getState().working).toBe(false);
  } finally { window.removeEventListener("pi-science-approval-mode-changed", received); }
});

it.each([
  { persistentGrant: false, warning: "This call was allowed once, but Always allow could not be saved." },
  { persistentGrant: null, warning: "The Always allow save could not be verified; check MCP settings." },
  { persistentGrant: true, warning: "Always allow was saved, but runtime policy refresh failed." },
])("closes the confirmed approval and displays the explicit persistence outcome: $persistentGrant", async (outcome) => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/messages")) return jsonResponse({ messages: [] });
    if (url.includes("/state")) return jsonResponse(state("session-a"));
    if (url.startsWith("/api/sessions?")) return jsonResponse([]);
    if (url.includes("/interactions/")) return jsonResponse({ ok: true, ...outcome });
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  await useRuntimeStore.getState().connect("/workspace", "session-a");
  const source = FakeEventSource.instances[0];
  source.open();
  source.emit("interaction.requested", { type: "interaction.requested", requestId: "approval", kind: "permission", method: "confirm",
    mcpGrant: { connectorId: "connector", toolName: "echo" } });
  await useRuntimeStore.getState().respondToInteraction({ confirmed: true, alwaysAllow: true });
  expect(useRuntimeStore.getState().pendingInteraction).toBeNull();
  expect(JSON.stringify(useRuntimeStore.getState().thread.blocks)).toContain(outcome.warning);
  const posts = fetchMock.mock.calls.filter(([input]) => String(input).includes("/interactions/"));
  expect(posts).toHaveLength(1);
  expect(JSON.parse(String(posts[0][1]?.body))).toEqual({ confirmed: true, alwaysAllow: true });
  expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/mcp/"))).toBe(false);
});

it("keeps Always allow pending after failed confirmation without issuing a separate grant request", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/messages")) return jsonResponse({ messages: [] });
    if (url.includes("/state")) return jsonResponse(state("session-a"));
    if (url.startsWith("/api/sessions?")) return jsonResponse([]);
    if (url.includes("/interactions/")) return jsonResponse({ error: "Worker exited" }, 409);
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  await useRuntimeStore.getState().connect("/workspace", "session-a");
  const source = FakeEventSource.instances[0]; source.open();
  source.emit("interaction.requested", { type: "interaction.requested", requestId: "approval", kind: "permission", method: "confirm",
    mcpGrant: { connectorId: "connector", toolName: "echo" } });
  await expect(useRuntimeStore.getState().respondToInteraction({ confirmed: true, alwaysAllow: true })).rejects.toThrow(/Worker exited.*check MCP settings/);
  expect(useRuntimeStore.getState().pendingInteraction?.requestId).toBe("approval");
  expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/mcp/"))).toBe(false);
});
