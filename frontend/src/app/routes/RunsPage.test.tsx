import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, type MemoryRouterProps } from "react-router-dom";
import type { ExecutionRecord } from "@pi-science/contracts";
import i18n from "../../i18n";
import { queryClient } from "../../lib/client/query-client";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { invalidateRuns, runQuery } from "../../lib/runs";
import { sessionKey } from "../../lib/client/session-key";
import { useUiStore } from "../../lib/ui";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { RunsPage } from "./RunsPage";
import { BackgroundExecutionDock, BackgroundExecutionsProvider, useBackgroundExecution } from "../../components/conversation/BackgroundExecutions";

vi.mock("../../lib/workspace", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/workspace")>(),
  useRequiredWorkspaceCwd: () => "/workspace",
}));

const subscribeExecutionInvalidation = vi.hoisted(() => vi.fn((_cwd: string, options: { onConnectionChange: (connected: boolean) => void }) => {
  options.onConnectionChange(true);
  return () => undefined;
}));

vi.mock("../../lib/runs/execution-events", () => ({
  subscribeExecutionInvalidation,
}));

vi.mock("../../components/feedback/feedback-context", () => ({
  useFeedback: () => ({ toast: vi.fn() }),
}));

const kernelExecution: ExecutionRecord = {
  schema_version: 1,
  execution_id: "exec_kernel",
  kind: "kernel_cell",
  surface: "python",
  status: "succeeded",
  workspace_id: "/workspace",
  created_at: "2026-08-15T01:00:00.000Z",
  started_at: "2026-08-15T01:00:00.000Z",
  ended_at: "2026-08-15T01:00:02.500Z",
  producer: "node-kernel-gateway",
  correlation: { session_id: "B", request_id: "request-1" },
  request: { notebook_id: "analysis.ipynb", code: "print('ok')\n2 + 2", language: "python" },
  runtime: { cwd: "/workspace", gateway_timeout_ms: 125_000 },
  result: { stdout_preview: "ok\n", output_preview: "4" },
  files: { read: [{ path: "data/input.csv", detection: "explicit" }], written: [{ path: "outputs/result.csv", detection: "snapshot", sha256: "example-hash", artifact_version: 2 }] },
  artifacts: [{ artifact_id: "artifact-result", version: 2, relation: "output" }],
};

const jobExecution: ExecutionRecord = {
  schema_version: 1,
  execution_id: "exec_job",
  kind: "job",
  surface: "local",
  status: "failed",
  workspace_id: "/workspace",
  created_at: "2026-08-15T02:00:00.000Z",
  started_at: "2026-08-15T02:00:00.000Z",
  ended_at: "2026-08-15T02:00:01.000Z",
  producer: "node-job-coordinator",
  correlation: { job_id: "job_1" },
  request: { command: ["node", "train.js"] },
  runtime: { platform: "darwin" },
  result: { exit_code: 1, stderr_preview: "training failed" },
  files: { read: [], written: [] },
  artifacts: [],
};

const toolExecution: ExecutionRecord = {
  schema_version: 1,
  execution_id: "exec_tool",
  kind: "tool",
  surface: "pi",
  status: "running",
  workspace_id: "/workspace",
  created_at: "2026-08-15T03:00:00.000Z",
  started_at: "2026-08-15T03:00:00.000Z",
  producer: "agent-event-observer",
  correlation: { session_id: "B", tool_call_id: "call-1" },
  request: { tool: "write", input: { path: "report.md" } },
  runtime: { model: "test-model" },
  result: {},
  files: { read: [], written: [{ path: "report.md", detection: "explicit" }] },
  artifacts: [],
};

const jobInB: ExecutionRecord = { ...jobExecution, correlation: { session_id: "B", tool_call_id: "job-call" } };
const sessions = [
  { id: "A", cwd: "/workspace", name: "Conversation A", updated_at: "2026-08-15T10:00:00.000Z" },
  { id: "B", cwd: "/workspace", name: "Conversation B", updated_at: "2026-08-15T11:00:00.000Z" },
];
let records: ExecutionRecord[];
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const { pathname, searchParams } = new URL(String(input), "http://localhost");
  if (pathname === "/api/executions") {
    const scoped = records.filter((run) => run.correlation.session_id === searchParams.get("session_id"));
    const search = searchParams.get("search");
    const filtered = scoped.filter((run) =>
      (!search || JSON.stringify(run.request).includes(search)) &&
      (searchParams.get("only_errors") !== "true" || ["failed", "timed_out", "interrupted", "lost"].includes(run.status)),
    );
    const offset = Number(searchParams.get("offset") ?? 0);
    const limit = Number(searchParams.get("limit") ?? 100);
    const status_counts: Record<string, number> = {};
    for (const run of scoped) status_counts[run.status] = (status_counts[run.status] ?? 0) + 1;
    return json({ executions: filtered.slice(offset, offset + limit), total: scoped.length, filtered_total: filtered.length, offset, limit, status_counts });
  }
  if (pathname === "/api/executions/exec_managed/detach" && init?.method === "POST") {
    records = records.map((record) => record.execution_id === "exec_managed"
      ? { ...record, request: { ...record.request, foreground_wait_until: 0 } }
      : record);
    return json(records.find((record) => record.execution_id === "exec_managed"));
  }
  if (pathname === "/api/jobs/job_background123456/cancel" && init?.method === "POST") {
    records = records.map((record) => record.correlation.job_id === "job_background123456"
      ? { ...record, status: "cancelled", ended_at: "2026-08-15T03:00:05.000Z" }
      : record);
    return json({ job_id: "job_background123456", status: "cancelled" });
  }
  if (pathname === "/api/executions/exec_notebook/cancel" && init?.method === "POST") {
    records = records.map((record) => record.execution_id === "exec_notebook"
      ? { ...record, status: "cancelled", ended_at: "2026-08-15T03:00:05.000Z" }
      : record);
    return json({ execution_id: "exec_notebook", status: "cancelled" });
  }
  if (pathname.endsWith("/logs")) return json({ stdout: "long recorded output\n".repeat(60), stderr: "recorded stderr", source: "preview", complete: false });
  if (pathname === "/api/artifacts/artifact-result") return json({ path: "outputs/result.csv", artifact_id: "artifact-result", version: 2, sha256: "example-artifact-hash" });
  const record = records.find((run) => pathname === `/api/executions/${run.execution_id}`);
  return record ? json(record) : json({ error: "Execution not found" }, 404);
});
const requests = () => fetchMock.mock.calls.map(([input]) => new URL(String(input), "http://localhost"));
const listRequests = () => requests().filter((url) => url.pathname === "/api/executions");
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const loadSessions = vi.fn(async () => sessions);
const loadMoreSessions = vi.fn(async () => 0);
const connect = vi.fn();
const sendPrompt = vi.fn();
const writeText = vi.fn(async () => undefined);
const openInspector = vi.fn();

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output aria-label="location">{pathname}{search}</output>;
}

function show(entry: NonNullable<MemoryRouterProps["initialEntries"]>[number]) {
  render(<AstryxTestWrapper><QueryClientProvider client={queryClient}>
    <MemoryRouter initialEntries={[entry]}>
      <LocationProbe />
      <Routes>
        <Route path="/workspace/:cwd/runs" element={<RunsPage />} />
        <Route path="/workspace/:cwd/session/A" element={<EmbeddedRuns />} />
        <Route path="/workspace/:cwd/session/B" element={<h1>Returned to B</h1>} />
        <Route path="/workspace/:cwd/files" element={<h1>Files</h1>} />
      </Routes>
    </MemoryRouter>
  </QueryClientProvider></AstryxTestWrapper>);
}

function EmbeddedRuns() {
  return new URLSearchParams(useLocation().search).get("view") === "runs" ? <RunsPage sessionId="A" /> : <h1>Returned to A</h1>;
}

beforeAll(async () => { await i18n.changeLanguage("en"); });
beforeEach(() => {
  records = [toolExecution, jobInB, kernelExecution];
  useRuntimeStore.setState({ cwd: "/workspace", activeSessionId: "A", sessions, sessionsHasMore: false, sessionsLoading: false, loadSessions, loadMoreSessions, connect, sendPrompt, composerDrafts: {} });
  useUiStore.setState({ openInspector });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("starts with the opening conversation even when empty and resets browsing state without switching it", async () => {
  show("/workspace/%2Fworkspace/session/A?view=runs");
  expect(await screen.findByText("No executions to show")).toBeVisible();
  expect(listRequests().map((url) => url.searchParams.get("session_id"))).toEqual(["A"]);
  const picker = screen.getByRole("button", { name: /^Conversation:/ });
  expect(picker).toHaveTextContent("Conversation A");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no match" } });
  fireEvent.click(screen.getByRole("button", { name: "Only errors" }));
  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Conversation B" }));

  const job = await screen.findByRole("button", { name: /node train.js/ });
  expect(job).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(screen.getByRole("button", { name: "All executions" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Only errors" })).toHaveAttribute("aria-pressed", "false");
  expect(screen.queryByRole("tab")).toBeNull();
  expect(requests().some((url) => url.pathname.endsWith("/logs"))).toBe(false);
  expect(listRequests().at(-1)?.searchParams.get("offset")).toBe("0");
  expect(useRuntimeStore.getState().activeSessionId).toBe("A");
  expect(connect).not.toHaveBeenCalled();
  expect(screen.getByLabelText("location")).toHaveTextContent("/workspace/%2Fworkspace/session/A?view=runs&session_id=B");
  fireEvent.click(screen.getByRole("link", { name: "Back to research" }));
  expect(await screen.findByRole("heading", { name: "Returned to A" })).toBeVisible();
});

it("drops an execution deep link when switching conversations", async () => {
  const executionInA: ExecutionRecord = {
    ...kernelExecution,
    execution_id: "exec_in_a",
    correlation: { session_id: "A", request_id: "request-a" },
  };
  records = [executionInA, toolExecution, jobInB, kernelExecution];
  show("/workspace/%2Fworkspace/runs?execution=exec_in_a");
  const picker = await screen.findByRole("button", { name: /^Conversation:/ });
  await waitFor(() => expect(picker).toHaveTextContent("Conversation A"));

  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Conversation B" }));
  await waitFor(() => expect(screen.getByLabelText("location")).toHaveTextContent("session_id=B"));
  expect(screen.getByLabelText("location")).not.toHaveTextContent("execution=");
  await waitFor(() => expect(listRequests().some((url) => url.searchParams.get("session_id") === "B")).toBe(true));
  expect(await screen.findByRole("button", { name: /node train\.js/ })).toBeVisible();
});

it("defaults workspace history to the latest conversation and makes no list request without one", async () => {
  const route = "/workspace/%2Fworkspace/runs";
  show(route);
  expect(await screen.findByRole("button", { name: /node train.js/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /^Conversation:/ })).toHaveTextContent("Conversation B");
  cleanup();
  fetchMock.mockClear();
  useRuntimeStore.setState({ sessions: [], activeSessionId: null });
  show(route);
  expect(screen.getByText("No conversations in this workspace")).toBeVisible();
  expect(loadSessions).toHaveBeenCalledWith("/workspace");
  expect(listRequests()).toEqual([]);
});

it("loads the workspace conversation list for a cold URL without activating a conversation", async () => {
  useRuntimeStore.setState({ sessions: [], activeSessionId: null });
  loadSessions.mockImplementationOnce(async () => {
    useRuntimeStore.setState({ sessions });
    return sessions;
  });
  show("/workspace/%2Fworkspace/runs?session_id=B");
  fireEvent.click(await screen.findByRole("button", { name: "Conversation: Conversation B" }));
  expect(await screen.findByRole("menuitemradio", { name: "Conversation A" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Conversation:/ })).toHaveTextContent("Conversation B");
  expect(loadSessions).toHaveBeenCalledWith("/workspace");
  expect(connect).not.toHaveBeenCalled();
});

it("loads conversations beyond the first 30 without changing the opening conversation", async () => {
  const firstPage = [sessions[0]!, ...Array.from({ length: 29 }, (_, index) => ({
    id: `newer-${index}`, name: `Newer conversation ${index}`, cwd: "/workspace",
  }))];
  useRuntimeStore.setState({ sessions: firstPage, sessionsHasMore: true });
  loadMoreSessions.mockImplementationOnce(async () => {
    useRuntimeStore.setState({ sessions: [...firstPage, sessions[1]!], sessionsHasMore: false });
    return 1;
  });

  show("/workspace/%2Fworkspace/session/A?view=runs");
  await screen.findByText("No executions to show");
  const picker = screen.getByRole("button", { name: /^Conversation:/ });
  fireEvent.click(picker);
  expect(await screen.findAllByRole("menuitemradio")).toHaveLength(30);
  fireEvent.click(picker);
  fireEvent.click(screen.getByRole("button", { name: "Load older conversations" }));
  expect(loadMoreSessions).toHaveBeenCalledOnce();
  expect(picker).toHaveTextContent("Conversation A");

  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Conversation B" }));
  expect(await screen.findByRole("button", { name: /node train.js/ })).toBeVisible();
  expect(listRequests().map((url) => url.searchParams.get("session_id"))).toEqual(["A", "B"]);
  expect(connect).not.toHaveBeenCalled();
  expect(useRuntimeStore.getState().activeSessionId).toBe("A");
  fireEvent.click(screen.getByRole("link", { name: "Back to research" }));
  expect(await screen.findByRole("heading", { name: "Returned to A" })).toBeVisible();
});

it("loads later pages and sends both filters to the server before pagination", async () => {
  records = Array.from({ length: 125 }, (_, index) => ({
    ...toolExecution, execution_id: `exec-${index}`, request: { title: `Task ${index}` },
    status: index === 120 ? "cancelled" : index === 121 ? "failed" : "succeeded",
  }));
  show("/workspace/%2Fworkspace/runs?session_id=B");
  expect(await screen.findByText("125 recorded executions")).toBeVisible();
  expect(screen.getByText("1 problem")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  expect(await screen.findByText("Task 99", { exact: true })).toBeVisible();
  expect(screen.getByText("Task 0", { exact: true })).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Task 12" } });
  fireEvent.click(screen.getByRole("button", { name: "Only errors" }));
  expect(await screen.findByText("Task 121", { exact: true })).toBeVisible();
  expect(screen.queryByText("Task 120", { exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  expect(listRequests().at(-1)?.searchParams.toString()).toContain("search=Task+12&only_errors=true&offset=0");
  expect(screen.getByRole("button", { name: "Only errors" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "All executions" }));
  expect(await screen.findByText("Task 120", { exact: true })).toBeVisible();
  expect(screen.getByRole("searchbox")).toHaveValue("Task 12");
  expect(screen.getByRole("button", { name: "All executions" })).toHaveAttribute("aria-pressed", "true");
  expect(listRequests().at(-1)?.searchParams.has("only_errors")).toBe(false);
  expect(listRequests().every((url) => url.searchParams.get("session_id") === "B")).toBe(true);
});

it("loads one inline detail at a time and supports scrollable copied evidence, files and artifacts", async () => {
  show("/workspace/%2Fworkspace/runs?session_id=B");
  const tool = await screen.findByRole("button", { name: /write.*report.md/ });
  fireEvent.click(tool);
  expect(tool).toHaveAttribute("aria-expanded", "true");
  expect(await screen.findByText("Incomplete log · Recorded preview")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Copy stdout" }));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("long recorded output"));
  expect(screen.getByLabelText("stdout")).toHaveClass("overflow-auto");
  expect(screen.getByRole("link", { name: "Locate in conversation" })).toHaveAttribute("href", "/workspace/%2Fworkspace/session/B?focus=tool-call-1");
  fireEvent.click(screen.getByRole("button", { name: /print\('ok'\)/ }));
  expect(tool).toHaveAttribute("aria-expanded", "false");
  expect(screen.getAllByRole("region", { name: "Execution details" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Copy Recorded code" }));
  expect(writeText).toHaveBeenCalledWith("print('ok')\n2 + 2");
  fireEvent.click(screen.getByText("Detailed execution evidence"));
  const evidence = screen.getByLabelText("Original execution record");
  expect(evidence).toHaveTextContent("example-hash");
  expect(evidence).toHaveTextContent('"version": 2');
  fireEvent.click(screen.getByRole("button", { name: "Copy Original execution record" }));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('"sha256": "example-hash"'));
  fireEvent.click(screen.getByRole("button", { name: "data/input.csv" }));
  expect(openInspector).toHaveBeenCalledWith(expect.objectContaining({ path: "data/input.csv" }));
  fireEvent.click(screen.getByRole("button", { name: /artifact-result/ }));
  await waitFor(() => expect(openInspector).toHaveBeenCalledWith(expect.objectContaining({ path: "outputs/result.csv", artifactId: "artifact-result", version: 2, sha256: "example-artifact-hash", versionSource: "pinned" })));
  expect(requests().find((url) => url.pathname === "/api/artifacts/artifact-result")?.searchParams.get("version")).toBe("2");
  fireEvent.click(screen.getByRole("button", { name: /print\('ok'\)/ }));
  expect(screen.queryByRole("region", { name: "Execution details" })).toBeNull();
});

it("appends Ask Agent evidence only to the record's own unsent draft", async () => {
  const a = sessionKey("/workspace", "A");
  const b = sessionKey("/workspace", "B");
  useRuntimeStore.getState().setDraft("A's draft", a);
  useRuntimeStore.getState().setDraft("B's draft", b);
  show("/workspace/%2Fworkspace/session/A?view=runs&session_id=B");
  fireEvent.click(await screen.findByRole("button", { name: /node train.js/ }));
  await screen.findByText("recorded stderr");
  fireEvent.click(screen.getByRole("button", { name: "Ask Agent" }));
  expect(await screen.findByRole("heading", { name: "Returned to B" })).toBeVisible();
  const { composerDrafts } = useRuntimeStore.getState();
  expect(composerDrafts[a]?.value).toBe("A's draft");
  expect(composerDrafts[b]?.value).toMatch(/^B's draft\n\nPlease analyze/);
  for (const evidence of ["exec_job", "failed", "train.js", "recorded stderr"]) expect(composerDrafts[b]?.value).toContain(evidence);
  expect(sendPrompt).not.toHaveBeenCalled();
});

it("opens an older direct record in its actual conversation and deduplicates it after paging", async () => {
  records = [...Array.from({ length: 50 }, (_, index) => ({ ...toolExecution, execution_id: `fresh-${index}`, request: { tool: `newer-${index}` } })), kernelExecution];
  show("/workspace/%2Fworkspace/runs?session_id=A&execution=exec_kernel");
  const detail = await screen.findByRole("region", { name: "Execution details" });
  expect(detail).toBeVisible();
  expect(screen.getByRole("button", { name: /print\('ok'\)/ })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: /^Conversation:/ })).toHaveTextContent("Conversation B");
  expect(listRequests().every((url) => url.searchParams.get("session_id") === "B")).toBe(true);
  fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Load more" })).toBeNull());
  expect(screen.getAllByRole("region", { name: "Execution details" })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: /print\('ok'\)/ })).toHaveLength(1);
});

it.each(["only errors", "search"])("drops the direct target after applying %s and keeps the browse session", async (filter) => {
  show("/workspace/%2Fworkspace/session/A?view=runs&execution=exec_kernel");
  expect(await screen.findByRole("region", { name: "Execution details" })).toBeVisible();

  if (filter === "only errors") {
    fireEvent.click(screen.getByRole("button", { name: "Only errors" }));
    expect(await screen.findByRole("button", { name: /node train.js/ })).toBeVisible();
    expect(listRequests().at(-1)?.searchParams.get("only_errors")).toBe("true");
  } else {
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no match" } });
    expect(await screen.findByText("No executions to show")).toBeVisible();
    expect(listRequests().at(-1)?.searchParams.get("search")).toBe("no match");
  }

  expect(screen.queryByRole("button", { name: /print\('ok'\)/ })).toBeNull();
  expect(screen.queryByRole("region", { name: "Execution details" })).toBeNull();
  expect(screen.getByRole("button", { name: /^Conversation:/ })).toHaveTextContent("Conversation B");
  expect(listRequests().every((url) => url.searchParams.get("session_id") === "B")).toBe(true);
  fireEvent.click(screen.getByRole("link", { name: "Back to research" }));
  expect(await screen.findByRole("heading", { name: "Returned to A" })).toBeVisible();
});

it("shows a sessionless direct execution without listing executions or offering Ask Agent", async () => {
  records = [jobExecution];
  show("/workspace/%2Fworkspace/runs?execution=exec_job");
  expect(await screen.findByRole("heading", { name: "node train.js" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /^Conversation:/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Ask Agent" })).toBeNull();
  expect(listRequests()).toEqual([]);
});

it("refreshes a cached direct execution when the completion event arrives during a stale read", async () => {
  records = [{ ...jobExecution, status: "running", ended_at: undefined, result: {} }];
  show("/workspace/%2Fworkspace/runs?execution=exec_job");
  const detail = await screen.findByRole("region", { name: "Execution details" });
  expect(within(detail).getByText("Running")).toBeVisible();
  await within(detail).findByText("recorded stderr");

  let releaseRead!: () => void;
  const heldRead = new Promise<void>((resolve) => { releaseRead = resolve; });
  const respond = fetchMock.getMockImplementation()!;
  const readStarted = vi.fn();
  fetchMock.mockImplementationOnce(async (input) => {
    const response = await respond(input);
    readStarted();
    await heldRead;
    return response;
  });
  const staleRefresh = queryClient.refetchQueries({ queryKey: runQuery("/workspace", "exec_job").queryKey });
  await waitFor(() => expect(readStarted).toHaveBeenCalledOnce());

  records = [{ ...jobExecution, status: "succeeded", result: { exit_code: 0 } }];
  const completion = invalidateRuns("/workspace");
  try {
    expect(await within(detail).findByText("Succeeded")).toBeVisible();
  } finally {
    releaseRead();
    await Promise.all([staleRefresh, completion]);
  }
  expect(within(detail).getByText("Succeeded")).toBeVisible();
  expect(within(detail).queryByText("Running")).toBeNull();
  expect(listRequests()).toEqual([]);
});

it("reports a missing explicit execution without substituting other executions", async () => {
  show("/workspace/%2Fworkspace/runs?execution=missing");
  expect(await screen.findByRole("alert")).toHaveTextContent("Execution missing was not found");
  expect(listRequests()).toEqual([]);
});

it("keeps Load more in flight when a live update refreshes the history", async () => {
  records = Array.from({ length: 52 }, (_, index) => ({
    ...toolExecution,
    execution_id: `exec-${index}`,
    request: { title: `Task ${index}` },
    status: index === 50 ? "running" : "succeeded",
  }));
  show("/workspace/%2Fworkspace/runs?session_id=B");
  expect(await screen.findByText("1 running execution")).toBeVisible();

  let releasePage!: () => void;
  const heldPage = new Promise<void>((resolve) => { releasePage = resolve; });
  const respond = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementationOnce(async (input) => {
    const response = await respond(input);
    await heldPage;
    return response;
  });
  fireEvent.click(screen.getByRole("button", { name: "Load more" }));
  await waitFor(() => expect(listRequests().at(-1)?.searchParams.get("offset")).toBe("50"));

  records = [
    { ...toolExecution, execution_id: "recently-added", request: { title: "New execution" }, status: "succeeded" },
    ...records.map((run) => ({ ...run, status: "succeeded" as const })),
  ];
  const refresh = invalidateRuns("/workspace");
  releasePage();
  await refresh;

  expect(await screen.findByText("New execution")).toBeVisible();
  expect(screen.getByText("53 recorded executions")).toBeVisible();
  expect(screen.queryByText("1 running execution")).toBeNull();
  expect(screen.getByText("Task 51")).toBeVisible();
  expect(screen.getAllByText("Task 49")).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
});

it("cancels an active background Bash job from its execution details", async () => {
  records.push({
    ...jobExecution,
    execution_id: "exec_background",
    status: "running",
    ended_at: undefined,
    correlation: { session_id: "B", job_id: "job_background123456" },
    request: { tool: "bash", command: ["/bin/bash", "-c", "sleep 10"] },
    result: {},
  });
  show("/workspace/%2Fworkspace/runs?execution=exec_background");
  const button = await screen.findByRole("button", { name: "Cancel execution" });
  fireEvent.click(button);
  await waitFor(() => expect(button).not.toBeInTheDocument());
  expect(fetchMock.mock.calls).toEqual(expect.arrayContaining([
    [expect.stringContaining("/api/jobs/job_background123456/cancel"), expect.objectContaining({ method: "POST" })],
  ]));
});

it("shows completed cell progress and cancels a background Notebook from Runs", async () => {
  records.push({
    ...kernelExecution,
    kind: "tool",
    execution_id: "exec_notebook",
    status: "running",
    ended_at: undefined,
    request: { tool: "notebook_run", background: true, path: "analysis.ipynb" },
    result: { progress: { current: 1, total: 3 } },
  });
  show("/workspace/%2Fworkspace/runs?execution=exec_notebook");
  expect(await screen.findByText("1/3 cells completed")).toBeInTheDocument();
  const button = screen.getByRole("button", { name: "Cancel execution" });
  fireEvent.click(button);
  await waitFor(() => expect(button).not.toBeInTheDocument());
  expect(fetchMock.mock.calls).toEqual(expect.arrayContaining([
    [expect.stringContaining("/api/executions/exec_notebook/cancel"), expect.objectContaining({ method: "POST" })],
  ]));
});

it("opens, detaches, and cancels conversation executions without a separate event stream", async () => {
  subscribeExecutionInvalidation.mockClear();
  const onOpen = vi.fn();
  records = [
    {
      ...jobExecution, execution_id: "exec_managed", status: "running", ended_at: undefined,
      correlation: { session_id: "B", operation_id: "run-1", tool_call_id: "provider-call", job_id: "job_background123456" },
      request: { tool: "bash", description: "Generate report", foreground_wait_until: Date.now() + 60_000 },
    },
    {
      ...toolExecution, execution_id: "exec_notebook",
      request: { tool: "notebook_run", background: true },
      result: { progress: { current: 1, total: 4 } },
    },
  ];
  function ToolLink() {
    const background = useBackgroundExecution({
      kind: "tool", id: "block", runId: "run-1", operationId: "tool-operation",
      callId: "provider-call", tool: "bash", status: "running",
    });
    return background && <button onClick={background.open}>Open tool execution</button>;
  }
  render(<AstryxTestWrapper>
    <BackgroundExecutionsProvider cwd="/workspace" sessionId="B" working onOpen={onOpen}>
      <ToolLink />
      <BackgroundExecutionDock waiting />
    </BackgroundExecutionsProvider>
  </AstryxTestWrapper>);

  expect(screen.getByRole("status")).toHaveTextContent("Waiting for background tasks");
  fireEvent.click(await screen.findByRole("button", { name: "Open tool execution" }));
  expect(onOpen).toHaveBeenLastCalledWith("exec_managed");
  expect(listRequests().some((url) => url.searchParams.get("background") === "true")).toBe(true);
  expect(subscribeExecutionInvalidation).not.toHaveBeenCalled();

  const openTasks = async (count: number) => {
    fireEvent.click(await screen.findByRole("button", { name: `${count} running` }));
    return within(await screen.findByRole("list"));
  };
  let tasks = await openTasks(2);
  expect(tasks.getByText("1/4 cells completed")).toBeVisible();
  fireEvent.click(tasks.getAllByRole("button", { name: "View logs" })[0]!);
  expect(onOpen).toHaveBeenLastCalledWith("exec_managed");

  tasks = await openTasks(2);
  fireEvent.click(tasks.getByRole("button", { name: "Run in background" }));
  await waitFor(() => expect(tasks.queryByRole("button", { name: "Run in background" })).toBeNull());
  expect(tasks.getByText("Generate report")).toBeVisible();
  fireEvent.click(tasks.getAllByRole("button", { name: "Cancel execution" })[0]!);
  expect(await screen.findByRole("button", { name: "1 running" })).toBeVisible();
  expect(tasks.queryByText("Generate report")).toBeNull();
  fireEvent.click(tasks.getByRole("button", { name: "Cancel execution" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "1 running" })).toBeNull());
  expect(screen.getByRole("status")).toHaveTextContent("Waiting for background tasks");
});
