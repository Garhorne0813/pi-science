import { describe, expect, it, vi } from "vitest";
import {
  clearLocalPromptRequests,
  dismissSteerRequest,
  findLocalPromptRequest,
  pendingSteerRequests,
  saveSteerRequest,
  localPromptRequests,
  pendingPromptRequests,
  promptContentDigest,
  removeLocalPromptRequest,
  saveLocalPromptRequest,
  updateLocalPromptRequest,
} from "./prompt-request-cache";
import { installClientTestEnvironment } from "./test-helpers";

installClientTestEnvironment();


function record(overrides: Partial<Parameters<typeof saveLocalPromptRequest>[0]> = {}) {
  const text = overrides.text ?? "draw the curve";
  return {
    cwd: "/workspace-a",
    sessionId: "session-a",
    clientMessageId: "8fd824aa-51d3-4f63-839c-09e021b7970b",
    contentDigest: promptContentDigest(text),
    text,
    createdAt: Date.now(),
    status: "pending" as const,
    ...overrides,
  };
}

describe("pending prompt request cache", () => {
  it("keeps only recovery metadata in shared storage and scopes draft lookups", () => {
    const saved = record();
    saveLocalPromptRequest(saved);

    expect(findLocalPromptRequest("/workspace-a", "session-a", saved.contentDigest)).toEqual(saved);
    expect(findLocalPromptRequest("/workspace-b", "session-a", saved.contentDigest)).toBeNull();
    expect(findLocalPromptRequest("/workspace-a", "session-b", saved.contentDigest)).toBeNull();
    const key = localStorage.key(0)!;
    expect(localStorage.getItem(key)).not.toContain(saved.text);
    expect(sessionStorage.getItem(key)).toBe(saved.text);
    updateLocalPromptRequest(saved.clientMessageId, { status: "accepted" });
    expect(sessionStorage.getItem(key)).toBeNull();
  });



  it("merges late tab writes without regressing status or resurrecting a persisted request", () => {
    const saved = record({ sessionId: "" });
    saveLocalPromptRequest(saved);
    updateLocalPromptRequest(saved.clientMessageId, { status: "accepted" });
    saveLocalPromptRequest({ ...saved, sessionId: "session-a", status: "pending" });
    expect(localPromptRequests("/workspace-a", "session-a")[0]?.status).toBe("accepted");
    removeLocalPromptRequest(saved.clientMessageId);
    saveLocalPromptRequest({ ...saved, sessionId: "session-a" });
    expect(pendingPromptRequests(saved.cwd)).toEqual([]);
  });

  it("keeps a retried attempt recoverable after a timeout and ignores older facts", () => {
    const saved = record({ status: "rejected" });
    saveLocalPromptRequest(saved);
    saveLocalPromptRequest({ ...saved, status: "pending" }, "attempt-a");
    expect(updateLocalPromptRequest(saved.clientMessageId, { status: "rejected" }, null)).toBeNull();
    updateLocalPromptRequest(saved.clientMessageId, { status: "indeterminate" }, "attempt-a");
    expect(pendingPromptRequests(saved.cwd)).toMatchObject([{ clientMessageId: saved.clientMessageId, attempt: "attempt-a", status: "indeterminate" }]);
  });

  it("isolates concurrent retry attempts and accepts an older attempt's durable proof", () => {
    const saved = record({ status: "rejected" });
    saveLocalPromptRequest(saved);
    const setItem = localStorage.setItem.bind(localStorage);
    const storage = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key.endsWith(".attempt") && value === "tab-a") {
        // Both tabs observed the rejection before either one published its own token.
        saveLocalPromptRequest({ ...saved, status: "pending" }, "tab-b");
      }
      setItem(key, value);
    });
    try {
      saveLocalPromptRequest({ ...saved, status: "pending" }, "tab-a");
    } finally {
      storage.mockRestore();
    }
    expect(updateLocalPromptRequest(saved.clientMessageId, { status: "rejected" }, "tab-b")).toBeNull();
    expect(pendingPromptRequests(saved.cwd)).toMatchObject([{ attempt: "tab-a", status: "pending" }]);
    expect(updateLocalPromptRequest(saved.clientMessageId, { status: "persisted" }, "tab-b", {
      cwd: "/different", sessionId: saved.sessionId,
    })).toBeNull();
    expect(updateLocalPromptRequest(saved.clientMessageId, { status: "persisted" }, "tab-b", saved)?.status).toBe("persisted");
    expect(pendingPromptRequests(saved.cwd)).toEqual([]);
  });

  it("keeps independent Steer IDs for identical messages and removes them by scope", () => {
    saveSteerRequest("/workspace-a", "session-a", "one", "private steer");
    saveSteerRequest("/workspace-a", "session-a", "two", "private steer");
    saveSteerRequest("/workspace-a", "session-b", "other", "private steer");
    sessionStorage.clear();
    expect(pendingSteerRequests("/workspace-a", "session-a").map((item) => item.clientMessageId)).toEqual(["one", "two"]);
    expect(pendingPromptRequests("/workspace-a")).toEqual([]);
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)!;
      expect(key + localStorage.getItem(key)).not.toContain("private steer");
    }
    clearLocalPromptRequests("/workspace-a", "session-a");
    expect(pendingSteerRequests("/workspace-a", "session-a")).toEqual([]);
    expect(pendingSteerRequests("/workspace-a", "session-b")).toHaveLength(1);
  });

  it.each(["pending", "indeterminate", "missing"] as const)(
    "publishes the server-authorized retry token when the local record is %s",
    (local) => {
      const prompt = record();
      if (local !== "missing") saveLocalPromptRequest({ ...prompt, status: local });
      const attempt = saveLocalPromptRequest(prompt, "server-retry");
      expect(attempt).toEqual({ status: "stored", attempt: "server-retry" });
      expect(updateLocalPromptRequest(prompt.clientMessageId, { status: "rejected" }, null)).toBeNull();
      expect(updateLocalPromptRequest(prompt.clientMessageId, { status: "accepted" }, attempt.attempt))
        .toMatchObject({ status: "accepted", attempt: "server-retry" });
    },
  );

  it("prunes superseded facts and discards a stale write racing a retry", () => {
    const prompt = record();
    saveLocalPromptRequest(prompt);
    for (let index = 0; index < 12; index++) {
      const attempt = `retry-${index}`;
      saveLocalPromptRequest(prompt, attempt);
      updateLocalPromptRequest(prompt.clientMessageId, { status: "rejected" }, attempt);
    }

    const setItem = localStorage.setItem.bind(localStorage);
    const storage = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (key.endsWith(".status.retry-11.indeterminate")) {
        saveLocalPromptRequest(prompt, "newest");
        updateLocalPromptRequest(prompt.clientMessageId, { status: "accepted" }, "newest");
      }
      setItem(key, value);
    });
    try {
      updateLocalPromptRequest(prompt.clientMessageId, { status: "indeterminate" }, "retry-11");
    } finally {
      storage.mockRestore();
    }
    const statusFacts = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
      .filter((key) => key?.includes(".status."));
    expect(statusFacts).toHaveLength(1);
    expect(statusFacts[0]).toMatch(/\.status\.newest\.accepted$/);
    expect(pendingPromptRequests(prompt.cwd)).toMatchObject([{ attempt: "newest", status: "accepted" }]);
    updateLocalPromptRequest(prompt.clientMessageId, { status: "persisted" }, "retry-11", prompt);
    expect(pendingPromptRequests(prompt.cwd)).toEqual([]);
  });

  it("keeps existing IDs recoverable when another tab goes over the soft admission limit", () => {
    const first = record({ clientMessageId: "slot-0" });
    saveLocalPromptRequest(first);
    const key = localStorage.key(0)!;
    const prefix = key.slice(0, -first.clientMessageId.length);
    const { text: _text, ...metadata } = first;
    for (let index = 1; index <= 512; index++) {
      // Other tabs can publish after a capacity check in this tab.
      const id = `slot-${index}`;
      localStorage.setItem(prefix + id, JSON.stringify({ ...metadata, clientMessageId: id }));
    }

    expect(pendingPromptRequests(first.cwd)).toHaveLength(513);
    expect(saveLocalPromptRequest(record({ clientMessageId: "new" })).status).toBe("capacity_exceeded");
    expect(updateLocalPromptRequest(first.clientMessageId, { status: "accepted" }, null, first))
      .toMatchObject({ status: "accepted" });
    removeLocalPromptRequest(first.clientMessageId);
    removeLocalPromptRequest("slot-512");
    expect(saveLocalPromptRequest(record({ clientMessageId: "new" })).status).toBe("stored");
  });

  it("dismisses only scoped Steer notices and bounds retained dismissal metadata", () => {
    for (let index = 0; index < 40; index++) {
      const id = `steer-${index}`;
      saveSteerRequest("/workspace-a", "session-a", id, "private steer");
      expect(dismissSteerRequest("/other", "session-a", id)).toBe(false);
      expect(dismissSteerRequest("/workspace-a", "session-a", id)).toBe(true);
    }
    expect(pendingSteerRequests("/workspace-a", "session-a")).toEqual([]);
    const retained = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!)
      .map((key) => localStorage.getItem(key))
      .filter((value) => value?.includes("dismissedAt"));
    expect(retained).toHaveLength(32);
    expect(saveLocalPromptRequest(record()).status).toBe("stored");
  });

  it("does not treat an expired request as successfully stored", () => {
    expect(saveLocalPromptRequest(record({ createdAt: Date.now() - 31 * 24 * 60 * 60 * 1000 })).status).toBe("expired");
  });

  it("allows active writes after more than 2048 successful requests", () => {
    for (let index = 0; index < 2050; index++) {
      expect(saveLocalPromptRequest(record({ clientMessageId: `complete-${index}`, status: "persisted" })).status).toBe("already_persisted");
    }
    expect(saveLocalPromptRequest(record()).status).toBe("stored");
    expect(pendingPromptRequests("/workspace-a")).toHaveLength(1);
  });

  it("removes metadata and receipt facts at the 30-day retention limit", () => {
    const saved = record();
    saveLocalPromptRequest(saved);
    updateLocalPromptRequest(saved.clientMessageId, { status: "accepted" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(saved.createdAt + 31 * 24 * 60 * 60 * 1000);
    try {
      expect(pendingPromptRequests(saved.cwd)).toEqual([]);
      expect(localStorage.length).toBe(0);
    } finally { clock.mockRestore(); }
  });

  it("retains pending IDs beyond the old record limit and expires draft text", () => {
    for (let index = 0; index < 40; index += 1) {
      const saved = record({ clientMessageId: String(index), createdAt: Date.now() - 8 * 60 * 60 * 1000 });
      expect(saveLocalPromptRequest(saved).status).toBe("stored");
    }
    const pending = pendingPromptRequests("/workspace-a");
    expect(pending).toHaveLength(40);
    expect(pending.every((request) => request.text === "")).toBe(true);
  });

  it("keeps the original creation time when a replay re-saves the same record", () => {
    const saved = record({ sessionId: "" });
    saveLocalPromptRequest(saved);
    saveLocalPromptRequest({ ...saved, sessionId: "session-b", createdAt: saved.createdAt + 60_000 });

    expect(findLocalPromptRequest("/workspace-a", "session-b", saved.contentDigest)?.createdAt).toBe(saved.createdAt);
  });

  it("lists unfinished requests for a workspace, including one with no session yet", () => {
    saveLocalPromptRequest(record({ clientMessageId: "blank", sessionId: "" }));
    saveLocalPromptRequest(record({ clientMessageId: "other", cwd: "/workspace-b" }));
    saveLocalPromptRequest(record({ clientMessageId: "landed" }));

    expect(pendingPromptRequests("/workspace-a").map((item) => item.clientMessageId)).toEqual(["blank", "landed"]);

    updateLocalPromptRequest("landed", { status: "persisted" });
    expect(pendingPromptRequests("/workspace-a").map((item) => item.clientMessageId)).toEqual(["blank"]);

    removeLocalPromptRequest("blank");
    expect(pendingPromptRequests("/workspace-a")).toEqual([]);
  });
});
