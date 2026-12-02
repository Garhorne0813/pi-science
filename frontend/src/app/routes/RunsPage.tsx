import { useDeferredValue, useEffect, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { ArtifactManifest, ExecutionLog, ExecutionRecord } from "@pi-science/contracts";
import { useFeedback } from "../../components/feedback/feedback-context";
import { WorkspacePage } from "../../components/layout/WorkspacePage";
import { ExecutionDetails } from "../../components/runs/ExecutionDetails";
import { ExecutionLedger } from "../../components/runs/ExecutionLedger";
import { RunsToolbar } from "../../components/runs/RunsToolbar";
import { fileName, workspaceRelativePath } from "../../components/runs/run-formatters";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { fileInspectorForPath } from "../../lib/artifacts";
import { apiRequest, ApiError } from "../../lib/client/api";
import { getSessionName } from "../../lib/client/session-names";
import { sessionKey } from "../../lib/client/session-key";
import { askExecutionPrompt, runQuery, sessionRunHistoryQuery } from "../../lib/runs";
import { subscribeExecutionInvalidation } from "../../lib/runs/execution-events";
import { useUiStore } from "../../lib/ui";
import { useRequiredWorkspaceCwd } from "../../lib/workspace";

const PAGE_SIZE = 50;

export function RunsPage({ sessionId }: { sessionId?: string } = {}) {
  const { t } = useTranslation();
  const { toast } = useFeedback();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const cwd = useRequiredWorkspaceCwd();
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  const sessionHref = (id: string) => `${root}/session/${encodeURIComponent(id)}`;
  const currentSessionId =
    sessionId ?? (location.state as { currentSessionId?: string } | null)?.currentSessionId;
  const executionId = params.get("execution") || undefined;
  const routeSessionId = params.get("session_id") || undefined;
  const sessions = useRuntimeStore((state) => state.sessions);
  const sessionsLoading = useRuntimeStore((state) => state.cwd === cwd && state.sessionsLoading);
  const loadSessions = useRuntimeStore((state) => state.loadSessions);
  const sessionsHasMore = useRuntimeStore((state) => state.cwd === cwd && state.sessionsHasMore);
  const loadMoreSessions = useRuntimeStore((state) => state.loadMoreSessions);
  const openInspector = useUiStore((state) => state.openInspector);
  const revealInFileTree = useUiStore((state) => state.revealInFileTree);
  const [liveConnected, setLiveConnected] = useState(false);
  const workspaceSessions = sessions.filter((session) => session.cwd === cwd);
  const latestSession = workspaceSessions.reduce<(typeof workspaceSessions)[number] | undefined>(
    (latest, session) => {
      const timestamp = session.updated_at ?? session.created_at ?? "";
      return !latest || timestamp > (latest.updated_at ?? latest.created_at ?? "") ? session : latest;
    },
    undefined,
  );

  const target = useQuery({
    ...runQuery(cwd, executionId ?? "", liveConnected),
    enabled: Boolean(executionId),
  });
  const selectedSessionId = executionId
    ? target.data?.correlation.session_id
    : (routeSessionId ?? currentSessionId ?? latestSession?.id);
  const options = new Map(
    workspaceSessions.map((session) => {
      const name = session.name || getSessionName(cwd, session.id);
      return [
        session.id,
        name === "New Session" ? t("conversation.newSession") : name || session.id.slice(0, 8),
      ];
    }),
  );
  if (selectedSessionId && !options.has(selectedSessionId)) {
    options.set(selectedSessionId, getSessionName(cwd, selectedSessionId) || selectedSessionId.slice(0, 8));
  }

  const needsSessionList = !sessionId && (!executionId || Boolean(selectedSessionId));
  useEffect(() => {
    if (!needsSessionList) return;
    const state = useRuntimeStore.getState();
    if (
      (state.cwd !== cwd || !state.sessionsLoading) &&
      !state.sessions.some((session) => session.cwd === cwd)
    )
      void loadSessions(cwd);
  }, [cwd, loadSessions, needsSessionList]);

  const hasExecutionQuery = Boolean(executionId || selectedSessionId);
  useEffect(() => {
    if (hasExecutionQuery)
      return subscribeExecutionInvalidation(cwd, { onConnectionChange: setLiveConnected });
  }, [cwd, hasExecutionQuery]);

  function selectSession(id: string) {
    const next = new URLSearchParams({ session_id: id });
    if (sessionId) next.set("view", "runs");
    setParams(next, { replace: true, state: location.state });
  }

  function openFile(path: string, artifact?: ArtifactManifest) {
    const relative = workspaceRelativePath(path, cwd);
    if (!relative) {
      toast(t("runs.fileOutsideWorkspace"), "error");
      return;
    }
    const inspector = fileInspectorForPath(relative, fileName(relative), "workspace", cwd);
    openInspector(
      artifact && inspector.variant === "file"
        ? {
            ...inspector,
            artifactId: artifact.artifact_id,
            version: artifact.version,
            sha256: artifact.sha256,
            versionSource: "pinned",
          }
        : inspector,
    );
  }

  function locateFile(path: string) {
    const relative = workspaceRelativePath(path, cwd);
    if (!relative) {
      toast(t("runs.fileOutsideWorkspace"), "error");
      return;
    }
    revealInFileTree(cwd, relative);
    navigate(`${root}/files`);
  }

  async function copyEvidence(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("runs.copied"), "success");
    } catch {
      toast(t("runs.copyError"), "error");
    }
  }

  function renderDetails(run: ExecutionRecord) {
    return (
      <ExecutionDetails
        run={run}
        cwd={cwd}
        onCopy={(value) => void copyEvidence(value)}
        onOpenFile={openFile}
        onLocateFile={locateFile}
        onOpenArtifact={(artifact) => {
          const query = new URLSearchParams({ cwd, version: String(artifact.version) });
          void apiRequest<ArtifactManifest>(
            `/api/artifacts/${encodeURIComponent(artifact.artifact_id)}?${query}`,
          ).then(
            (manifest) => openFile(manifest.path, manifest),
            () => toast(t("runs.artifactLoadError"), "error"),
          );
        }}
        onAsk={(record: ExecutionRecord, log?: ExecutionLog) => {
          const id = record.correlation.session_id;
          if (!id) return;
          const prompt = askExecutionPrompt(record, log);
          useRuntimeStore
            .getState()
            .setDraft((draft) => (draft ? `${draft}\n\n${prompt}` : prompt), sessionKey(cwd, id));
          navigate(sessionHref(id));
        }}
      />
    );
  }

  const backTo = currentSessionId ? sessionHref(currentSessionId) : root;
  return (
    <WorkspacePage contentClassName="max-w-[880px] space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-faint pb-3">
        <h1 className="text-2xl font-semibold text-text">{t("runs.title")}</h1>
        <Link
          to={backTo}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-input px-2 text-sm font-medium text-accent hover:bg-surface-hover"
        >
          <ArrowLeft size={15} aria-hidden="true" />
          {t("conversation.backToConversation")}
        </Link>
      </header>

      {selectedSessionId && (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={t("runs.session")}
            value={selectedSessionId}
            onChange={(event) => selectSession(event.target.value)}
            className="h-control w-full max-w-xs rounded-input border border-border bg-surface px-3 text-sm text-text"
          >
            {[...options].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          {sessionsHasMore && (
            <button
              type="button"
              disabled={sessionsLoading}
              onClick={() => void loadMoreSessions()}
              className="min-h-9 rounded-input border border-border bg-surface px-3 text-sm text-text hover:bg-surface-hover disabled:opacity-60"
            >
              {t(sessionsLoading ? "conversation.loadingSessions" : "conversation.loadMoreSessions")}
            </button>
          )}
        </div>
      )}

      {selectedSessionId ? (
        <SessionHistory
          key={JSON.stringify([cwd, selectedSessionId, executionId])}
          cwd={cwd}
          sessionId={selectedSessionId}
          target={target.data}
          liveConnected={liveConnected}
          renderDetails={renderDetails}
        />
      ) : executionId ? (
        target.data ? (
          renderDetails(target.data)
        ) : target.isError ? (
          <p role="alert" className="break-words text-sm text-error-text">
            {t(
              target.error instanceof ApiError && target.error.status === 404
                ? "runs.targetMissing"
                : "runs.targetLoadError",
              { id: executionId },
            )}
          </p>
        ) : (
          <p role="status" className="text-sm text-muted">
            {t("common.loading")}
          </p>
        )
      ) : (
        <p role="status" className="text-sm text-muted">
          {t(sessionsLoading ? "common.loading" : "runs.noSessions")}
        </p>
      )}
    </WorkspacePage>
  );
}

function SessionHistory({
  cwd,
  sessionId,
  target,
  liveConnected,
  renderDetails,
}: {
  cwd: string;
  sessionId: string;
  target?: ExecutionRecord;
  liveConnected: boolean;
  renderDetails: (run: ExecutionRecord) => ReactNode;
}) {
  const { t } = useTranslation();
  const [expandedId, setExpandedId] = useState<string | null>(target?.execution_id ?? null);
  const [pinTarget, setPinTarget] = useState(Boolean(target));
  const [search, setSearch] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const query = useDeferredValue(search.trim());
  const history = useInfiniteQuery(
    sessionRunHistoryQuery(
      cwd,
      { session_id: sessionId, search: query, only_errors: onlyErrors, limit: PAGE_SIZE },
      liveConnected,
    ),
  );
  const summary = history.data?.pages[0];

  const runsById = new Map<string, ExecutionRecord>();
  for (const page of history.data?.pages ?? []) {
    for (const run of page.executions) {
      if (!runsById.has(run.execution_id)) runsById.set(run.execution_id, run);
    }
  }
  const runs = [...runsById.values()];
  if (pinTarget && target && !runsById.has(target.execution_id)) runs.unshift(target);

  return (
    <>
      {summary && (
        <p aria-live="polite" className="flex flex-wrap gap-x-3 gap-y-1 text-sm tabular-nums text-muted">
          <span className="font-medium text-text">{t("runs.count", { count: summary.total ?? 0 })}</span>
          {summary.activeCount > 0 && <span>{t("runs.sessionActive", { count: summary.activeCount })}</span>}
          {summary.errorCount > 0 && (
            <span className="text-error-text">{t("runs.problemCount", { count: summary.errorCount })}</span>
          )}
        </p>
      )}
      <RunsToolbar
        search={search}
        onlyErrors={onlyErrors}
        onSearch={(value) => {
          setSearch(value);
          setPinTarget(false);
          setExpandedId(null);
        }}
        onOnlyErrors={(value) => {
          setOnlyErrors(value);
          setPinTarget(false);
          setExpandedId(null);
        }}
      />
      {history.isError && (
        <p role="alert" className="text-sm text-error-text">
          {t("runs.loadError")}
        </p>
      )}
      {runs.length ? (
        <ExecutionLedger
          runs={runs}
          targetId={pinTarget && summary ? target?.execution_id : undefined}
          expandedId={expandedId}
          onToggle={(id) => setExpandedId((open) => (open === id ? null : id))}
          renderDetails={renderDetails}
        />
      ) : history.isPending ? (
        <p role="status" className="text-sm text-muted">
          {t("common.loading")}
        </p>
      ) : (
        !history.isError && (
          <p className="rounded-card border border-border bg-surface p-5 text-sm text-muted">
            {t("runs.emptyState")}
          </p>
        )
      )}
      {history.hasNextPage && (
        <div className="flex justify-center">
          <button
            type="button"
            disabled={history.isFetching}
            onClick={() => void history.fetchNextPage()}
            className="min-h-9 rounded-input border border-border bg-surface px-4 text-sm text-text hover:bg-surface-hover disabled:opacity-60"
          >
            {t(history.isFetchingNextPage ? "common.loading" : "runs.loadMore")}
          </button>
        </div>
      )}
    </>
  );
}
