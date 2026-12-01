import { describe, expect, it, vi } from "vitest";

import { PiScienceClient } from "./pi-science-client";
import { installClientTestEnvironment } from "./test-helpers";


installClientTestEnvironment();


describe("PiScienceClient REST calls", () => {
  it("sends a stable client message ID and reads its delivery status", async () => {
    const id = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, status: "accepted", client_message_id: id }), { status: 202, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, status: "persisted", client_message_id: id, durable_message_id: "durable-1" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();

    await expect(client.sendPrompt("session-a", "status", id, "/workspace")).resolves.toMatchObject({ status: "accepted", client_message_id: id });
    await expect(client.getPromptRequestStatus("session-a", id, "/workspace")).resolves.toMatchObject({ status: "persisted", durable_message_id: "durable-1" });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string)).toEqual({ message: "status", client_message_id: id });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`/api/sessions/session-a/prompt-requests/${id}?cwd=%2Fworkspace`);
  });

  it.each([
    ["malformed JSON", "{"],
    ["missing status", '{"client_message_id":"prompt-id"}'],
    ["invalid status", '{"status":"unknown","client_message_id":"prompt-id"}'],
    ["missing ID", '{"status":"persisted"}'],
    ["different ID", '{"status":"persisted","client_message_id":"other-id"}'],
  ])("treats a successful HTTP response with %s as unconfirmed delivery", async (_label, body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 202 })));
    await expect(new PiScienceClient().sendPrompt("session-a", "original", "prompt-id", "/workspace")).rejects.toMatchObject({
      message: "Send prompt failed: invalid response payload", status: 202, deliveryState: "indeterminate",
    });
  });

  it("exposes the blocking prompt ID and ends its wait through the recovery endpoint", async () => {
    const id = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const blockingId = "91d824aa-51d3-4f63-839c-09e021b7970b";
    const dismissedAt = "2026-12-01T00:00:00.000Z";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, code: "prompt_request_in_flight", blocking_client_message_id: blockingId }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, status: "indeterminate", client_message_id: blockingId, dismissed_at: dismissedAt })));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();
    await expect(client.sendPrompt("session-a", "new", id, "/workspace")).rejects.toMatchObject({
      code: "prompt_request_in_flight", blockingClientMessageId: blockingId,
    });
    await expect(client.dismissPromptRequest("session-a", blockingId, "/workspace")).resolves.toEqual({
      status: "indeterminate", client_message_id: blockingId, dismissed_at: dismissedAt,
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(`/api/sessions/session-a/prompt-requests/${blockingId}/dismiss?cwd=%2Fworkspace`);
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
  });

  it("checks the original steer receipt after losing the POST reply without resending", async () => {
    const id = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("connection dropped"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, status: "accepted", client_message_id: id })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(new PiScienceClient().sendSteer("session-a", "focus", id, "/workspace")).resolves.toBe("accepted");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`/api/sessions/session-a/steer/${id}?cwd=%2Fworkspace`);
  });

  it("inherits backend model settings when creating a session", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "session-luna",
      cwd: "/workspace",
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();

    await client.createSession("/workspace");

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ cwd: "/workspace", config: {} });
  });

  it("repeats the create idempotency key so a replay adopts the first session", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "session-replay",
      cwd: "/workspace",
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();

    await client.createSession("/workspace", {
      model: "openai/gpt-4.1-mini",
      idempotencyKey: "8fd824aa-51d3-4f63-839c-09e021b7970b",
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      cwd: "/workspace",
      config: { model: "openai/gpt-4.1-mini" },
      idempotencyKey: "8fd824aa-51d3-4f63-839c-09e021b7970b",
    });
  });

  it("surfaces delete failures instead of silently removing the UI entry", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      error: "cannot delete a conversation while it is running",
    }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    })));
    const client = new PiScienceClient();

    await expect(client.deleteSession("session-a", "/workspace"))
      .rejects.toThrow("cannot delete");
  });

  it("preserves structured error metadata from abort responses", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: false,
      code: "runtime_evicted",
      error: "Pi runtime was evicted",
    }), {
      status: 410,
      headers: { "Content-Type": "application/json" },
    })));
    const client = new PiScienceClient();

    await expect(client.abort("session-a", "/workspace")).rejects.toMatchObject({
      code: "runtime_evicted",
      status: 410,
    });
  });

  it("preserves backend detail errors across conversation endpoints", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "session index unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Invalid API key" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();

    await expect(client.listSessions("/workspace")).rejects.toThrow("session index unavailable");
    await expect(client.sendPrompt("session-a", "hello", "8fd824aa-51d3-4f63-839c-09e021b7970b", "/workspace")).rejects.toThrow("Invalid API key");
  });

  it("requests paginated history and returns the cursor metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      messages: [{ id: "m2", role: "assistant", content: [] }],
      next_cursor: "eyJ2IjoxLCJvIjoxMjN9",
      has_more: true,
      snapshot_version: "456:789",
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();

    const page = await client.getMessagesPage("session-a", "/workspace", { before: "cursor/1", limit: 25 });

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/sessions/session-a/messages?cwd=%2Fworkspace&before=cursor%2F1&limit=25");
    expect(page).toMatchObject({ next_cursor: "eyJ2IjoxLCJvIjoxMjN9", has_more: true, snapshot_version: "456:789" });
    expect(page.messages[0]?.id).toBe("m2");
  });

  it("keeps client message identity in history and the restored message cache", async () => {
    const id = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      messages: [{ id: "durable-1", role: "user", client_message_id: id, content: [{ type: "text", text: "status" }] }],
      next_cursor: null,
      has_more: false,
      snapshot_version: "1:1",
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const client = new PiScienceClient();

    const page = await client.getMessagesPage("session-a", "/workspace");
    expect(page.messages[0]?.client_message_id).toBe(id);
    expect(client.getCachedMessages("session-a", "/workspace")?.[0]?.client_message_id).toBe(id);
  });

  it("preserves structured tool details through the history wire schema", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      messages: [{ id: "r1", role: "toolResult", content: [], details: { rows: 3 } }],
      next_cursor: null,
      has_more: false,
      snapshot_version: "1:1",
    }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const page = await new PiScienceClient().getMessagesPage("session-a", "/workspace");
    expect(page.messages[0]?.details).toEqual({ rows: 3 });
  });

  it("requests the lightweight user-message index", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      messages: [{ id: "u1", text: "first question", before: "cursor-u1" }],
      snapshot_version: "456:789",
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PiScienceClient();

    const index = await client.getUserMessageIndex("session-a", "/workspace");

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/sessions/session-a/messages/index?cwd=%2Fworkspace");
    expect(index.messages).toEqual([{ id: "u1", text: "first question", before: "cursor-u1" }]);
  });

  it("rejects malformed wire payloads at the REST seam", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      messages: [{ id: "m1", role: "assistant", content: [] }],
      next_cursor: null,
      has_more: "yes",
      snapshot_version: "456:789",
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));
    const client = new PiScienceClient();

    await expect(client.getMessagesPage("session-a", "/workspace"))
      .rejects.toThrow("Load messages failed: invalid response payload");
  });
});
