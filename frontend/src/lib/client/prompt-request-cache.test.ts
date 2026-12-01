import { describe, expect, it, vi } from "vitest";
import {
  findLocalPromptRequest,
  localPromptRequests,
  pendingPromptRequests,
  promptContentDigest,
  removeLocalPromptRequest,
  saveLocalPromptRequest,
  updateLocalPromptRequest,
} from "./prompt-request-cache";
import { installClientTestEnvironment } from "./test-helpers";

installClientTestEnvironment();

const V2_KEY = "pi-science.pending-prompt-requests.v2";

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

  it("migrates pending, accepted and indeterminate v2 requests without retaining shared text", () => {
    const rows = (["pending", "accepted", "indeterminate"] as const).map((status) => ({
      ...record({ clientMessageId: status, status, text: `private ${status}` }),
      schemaVersion: 2,
    }));
    localStorage.setItem(V2_KEY, JSON.stringify(rows));
    expect(localPromptRequests("/workspace-a", "session-a").map(({ status, text }) => ({ status, text }))).toEqual([
      { status: "pending", text: "private pending" },
      { status: "accepted", text: "" },
      { status: "indeterminate", text: "" },
    ]);
    expect(localStorage.getItem(V2_KEY)).toBeNull();
    expect(localPromptRequests("/workspace-a", "session-a")).toHaveLength(3);
  });

  it("keeps the v2 source on storage failure and can retry the upgrade", () => {
    const original = JSON.stringify([{ ...record(), schemaVersion: 2 }]);
    localStorage.setItem(V2_KEY, original);
    const failure = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    localPromptRequests("/workspace-a", "session-a");
    expect(localStorage.getItem(V2_KEY)).toBe(original);
    failure.mockRestore();
    expect(localPromptRequests("/workspace-a", "session-a")[0]?.text).toBe("draw the curve");
    expect(localStorage.getItem(V2_KEY)).toBeNull();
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
      expect(saveLocalPromptRequest(saved)).toBe(true);
    }
    const pending = pendingPromptRequests("/workspace-a");
    expect(pending).toHaveLength(40);
    expect(pending.every((request) => request.text === "")).toBe(true);
  });

  it("keeps the original creation time when a replay re-saves the same record", () => {
    const saved = record();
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
