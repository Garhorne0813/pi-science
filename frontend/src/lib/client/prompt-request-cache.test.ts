import { describe, expect, it } from "vitest";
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

  it("removes the legacy cache containing full prompts", () => {
    localStorage.setItem(V2_KEY, JSON.stringify([record()]));
    expect(localPromptRequests("/workspace-a", "session-a")).toEqual([]);
    expect(localStorage.getItem(V2_KEY)).toBeNull();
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
