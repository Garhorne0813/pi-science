import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutionRecord } from "@pi-science/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { askExecutionPrompt, runsPageQuery, sessionRunsQuery } from "./runs";

function record(status: ExecutionRecord["status"]): ExecutionRecord {
  return {
    schema_version: 1,
    execution_id: `exec_${status}`,
    kind: "tool",
    surface: "pi",
    status,
    workspace_id: "/workspace",
    created_at: "2026-08-15T01:00:00.000Z",
    producer: "test",
    correlation: {},
    request: {},
    runtime: {},
    result: {},
    files: { read: [], written: [] },
    artifacts: [],
  };
}

describe("session execution queries", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refreshes active executions quickly and idle ledgers quietly", () => {
    const interval = runsPageQuery("/workspace", { session_id: "A" }).refetchInterval;
    expect(runsPageQuery("/workspace", { session_id: "A" }, true).refetchInterval).toBe(false);
    expect(typeof interval).toBe("function");
    if (typeof interval !== "function") return;
    expect(interval({ state: { data: { executions: [], activeCount: 2 } } })).toBe(5_000);
    expect(interval({ state: { data: { executions: [record("succeeded")], activeCount: 0 } } })).toBe(30_000);
    expect(interval({ state: {} })).toBe(30_000);
  });

  it("requests only the selected session for the inspector", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ executions: [record("succeeded")] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await sessionRunsQuery("/workspace/demo", "session-1").queryFn({ signal: new AbortController().signal });

    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("session_id=session-1"), expect.anything());
  });
});

it("prefills relevant recorded evidence and bounds log excerpts", () => {
  const run = {
    ...record("failed"),
    request: { code: "print(42)", input: { limit: 5 } },
    runtime: { python: "3.12", unused: "discard this metadata" },
    result: { error: "Could not read input" },
    files: { read: [{ path: "input.csv", detection: "explicit" as const, sha256: "abc" }], written: [] },
    artifacts: [{ artifact_id: "output", version: 2, relation: "output" as const }],
  };
  const prompt = askExecutionPrompt(run, { stdout: "X".repeat(20_000), stderr: "Y".repeat(20_000) + "final error", complete: false });
  for (const evidence of ["exec_failed", "failed", "print(42)", '"limit": 5', "Could not read input", "recorded preview", "final error", "input.csv (SHA-256 abc)", "python: 3.12", "output v2"]) {
    expect(prompt).toContain(evidence);
  }
  expect(prompt).not.toContain("discard this metadata");
  expect(prompt.length).toBeLessThan(4_000);
});

it("aborts an obsolete history search when its observer switches filters", async () => {
  const signals: AbortSignal[] = [];
  const fetchMock = vi.fn((_url: string, init: RequestInit) => {
    signals.push(init.signal as AbortSignal);
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const observer = new QueryObserver(client, runsPageQuery("/workspace", { session_id: "A", search: "old" }));
  const unsubscribe = observer.subscribe(() => {});
  try {
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    observer.setOptions(runsPageQuery("/workspace", { session_id: "A", search: "new" }));
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringContaining("search=new"), expect.anything());
  } finally {
    unsubscribe();
    client.clear();
    vi.unstubAllGlobals();
  }
});
