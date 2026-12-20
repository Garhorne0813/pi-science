import { infiniteQueryOptions } from "@tanstack/react-query";
import type { ExecutionLog, ExecutionRecord } from "@pi-science/contracts";
import { apiRequest } from "../client/api";
import { queryClient } from "../client/query-client";

export const runsKey = (...selector: string[]) => ["runs", ...selector];

export async function invalidateRuns(cwd: string) {
  const queryKey = runsKey(cwd);
  const historyFilter = { queryKey: runsKey(cwd, "history") };
  const otherRefresh = queryClient.invalidateQueries({
    queryKey,
    predicate: (query) => query.queryKey[queryKey.length] !== "history",
  });

  const history = queryClient.getQueryCache().findAll(historyFilter);
  if (!history.length) return otherRefresh;

  // Let pagination finish before refreshing the loaded pages. Other queries
  // refresh immediately so an older response cannot swallow a completion event.
  const pendingHistory = history.filter((query) => query.isActive() && query.state.fetchStatus === "fetching");
  if (pendingHistory.length) await Promise.allSettled(pendingHistory.map((query) => query.promise));
  await Promise.all([otherRefresh, queryClient.invalidateQueries(historyFilter, { cancelRefetch: false })]);
}

interface RunsFilters {
  session_id: string;
  search?: string;
  only_errors?: boolean;
  background?: boolean;
  offset?: number;
  limit?: number;
}

async function fetchRunsPage(cwd: string, filters: RunsFilters, signal: AbortSignal) {
  const params = new URLSearchParams({ cwd, session_id: filters.session_id });
  if (filters.search) params.set("search", filters.search);
  if (filters.only_errors) params.set("only_errors", "true");
  if (filters.background) params.set("background", "true");
  if (filters.offset !== undefined) params.set("offset", String(filters.offset));
  if (filters.limit !== undefined) params.set("limit", String(filters.limit));
  // Keep contract validation out of the initial conversation bundle.
  const { executionListResponseSchema, EXECUTION_ERROR_STATUSES } = await import("@pi-science/contracts");
  const page = executionListResponseSchema.parse(
    await apiRequest<unknown>(`/api/executions?${params}`, { signal }),
  );
  const counts = page.status_counts ?? {};
  return {
    ...page,
    activeCount: (counts.pending ?? 0) + (counts.running ?? 0),
    errorCount: EXECUTION_ERROR_STATUSES.reduce((sum, status) => sum + (counts[status] ?? 0), 0),
  };
}

const pollingInterval = (active: boolean) => (active ? 5_000 : 30_000);

export const runsPageQuery = (cwd: string, filters: RunsFilters, liveConnected = false) => ({
  queryKey: runsKey(cwd, "page", JSON.stringify(filters)),
  queryFn: ({ signal }: { signal: AbortSignal }) => fetchRunsPage(cwd, filters, signal),
  staleTime: 0,
  refetchOnWindowFocus: true,
  refetchInterval: liveConnected
    ? (false as const)
    : (query: { state: { data?: { activeCount: number; executions: ExecutionRecord[] } } }) =>
        pollingInterval(
          Boolean(query.state.data?.activeCount || query.state.data?.executions.some(isActiveExecution)),
        ),
});

export const sessionRunsQuery = (cwd: string, sessionId: string, liveConnected = false) => ({
  ...runsPageQuery(cwd, { session_id: sessionId }, liveConnected),
  select: (page: Awaited<ReturnType<typeof fetchRunsPage>>) => page.executions,
});

export const sessionRunHistoryQuery = (cwd: string, filters: RunsFilters, liveConnected: boolean) =>
  infiniteQueryOptions({
    queryKey: runsKey(cwd, "history", JSON.stringify(filters)),
    initialPageParam: 0,
    queryFn: ({ signal, pageParam }) => fetchRunsPage(cwd, { ...filters, offset: pageParam }, signal),
    getNextPageParam: (page, _pages, offset) => {
      const nextOffset = offset + (page.limit ?? filters.limit ?? page.executions.length);
      return nextOffset < (page.filtered_total ?? 0) ? nextOffset : undefined;
    },
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: liveConnected
      ? false
      : (query) => pollingInterval(Boolean(query.state.data?.pages[0]?.activeCount)),
  });

export async function cancelRunJob(cwd: string, jobId: string) {
  await apiRequest(`/api/jobs/${encodeURIComponent(jobId)}/cancel?${new URLSearchParams({ cwd })}`, { method: "POST" });
  await invalidateRuns(cwd);
}

export async function releaseForegroundWait(cwd: string, executionId: string) {
  await apiRequest(`/api/executions/${encodeURIComponent(executionId)}/detach?${new URLSearchParams({ cwd })}`, { method: "POST" });
  await invalidateRuns(cwd);
}

export function isWaitingInForeground(run: ExecutionRecord, now = Date.now()) {
  return isActiveExecution(run) && typeof run.request.foreground_wait_until === "number" &&
    run.request.foreground_wait_until > now;
}

export function isActiveExecution(run: ExecutionRecord) {
  return run.status === "pending" || run.status === "running";
}

export const runLogQuery = (cwd: string, executionId: string) => ({
  queryKey: runsKey(cwd, executionId, "log"),
  staleTime: 0,
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const { executionLogResponseSchema } = await import("@pi-science/contracts");
    return executionLogResponseSchema.parse(
      await apiRequest<unknown>(
        `/api/executions/${encodeURIComponent(executionId)}/logs?${new URLSearchParams({ cwd })}`,
        { signal },
      ),
    );
  },
});

export const runQuery = (cwd: string, executionId: string, liveConnected = false) => ({
  queryKey: runsKey(cwd, "record", executionId),
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const { executionRecordSchema } = await import("@pi-science/contracts");
    return executionRecordSchema.parse(
      await apiRequest<unknown>(
        `/api/executions/${encodeURIComponent(executionId)}?${new URLSearchParams({ cwd })}`,
        { signal },
      ),
    );
  },
  staleTime: 0,
  refetchOnWindowFocus: true,
  refetchInterval: liveConnected
    ? (false as const)
    : (query: { state: { data?: ExecutionRecord } }) =>
        query.state.data && isActiveExecution(query.state.data) ? 5_000 : (false as const),
  retry: false as const,
});

export function executionArguments(run: ExecutionRecord) {
  const { input, language, cwd, timeout_seconds, requirement, notebook_path, cell_id, packages } =
    run.request;
  return Object.fromEntries(
    Object.entries({
      input,
      language,
      cwd,
      timeout_seconds,
      requirement,
      notebook_path,
      cell_id,
      packages,
    }).filter(([, value]) => value != null && value !== ""),
  );
}

export function askExecutionPrompt(run: ExecutionRecord, log?: ExecutionLog): string {
  const parts = [
    "Please analyze this recorded execution and explain the result. If it failed, explain the likely cause and suggest next steps.",
    `Execution ID: ${run.execution_id}\nStatus: ${run.status}`,
  ];
  const add = (label: string, value: string | undefined, limit = 2_000, tail = false) => {
    if (!value?.trim()) return;
    const excerpt =
      value.length <= limit ? value : tail ? `…\n${value.slice(-limit)}` : `${value.slice(0, limit)}\n…`;
    parts.push(`${label}:\n${excerpt}`);
  };
  add("Tool", run.request.tool);
  if (run.request.command?.length) add("Command arguments", JSON.stringify(run.request.command), 6_000);
  add(run.request.code_truncated ? "Recorded code (truncated)" : "Recorded code", run.request.code, 6_000);
  const args = executionArguments(run);
  if (Object.keys(args).length) add("Parameters", JSON.stringify(args, null, 2));

  add("Error", run.result.error);
  if (run.result.exit_code != null) parts.push(`Exit code: ${run.result.exit_code}`);
  add("Result preview", run.result.output_preview);
  const logLabel = log?.complete ? "excerpt" : "recorded preview";
  add(`stderr (${logLabel})`, log?.stderr || run.result.stderr_preview, 1_500, true);
  const stdout = log?.stdout || run.result.stdout_preview;
  if (stdout !== run.result.output_preview) add(`stdout (${logLabel})`, stdout, 1_500);

  for (const [label, files] of [
    ["Files read", run.files.read],
    ["Files written", run.files.written],
  ] as const) {
    add(
      label,
      files
        .slice(0, 8)
        .map((file) => (file.sha256 ? `${file.path} (SHA-256 ${file.sha256})` : file.path))
        .join("\n"),
    );
  }
  add(
    "Artifacts",
    run.artifacts
      .slice(0, 8)
      .map((ref) => `${ref.artifact_id} v${ref.version} (${ref.relation})`)
      .join("\n"),
  );
  const environment = [
    "environment_id",
    "environment_revision_id",
    "python",
    "platform",
    "sandbox",
    "cwd",
  ].flatMap((key) => (typeof run.runtime[key] === "string" ? [`${key}: ${run.runtime[key]}`] : []));
  add("Environment", environment.join("\n"));
  return parts.join("\n\n");
}

export async function cancelBackgroundNotebook(cwd: string, executionId: string) {
  await apiRequest(`/api/executions/${encodeURIComponent(executionId)}/cancel?${new URLSearchParams({ cwd })}`, { method: "POST" });
  await invalidateRuns(cwd);
}
