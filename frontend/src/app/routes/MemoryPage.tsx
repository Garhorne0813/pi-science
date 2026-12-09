import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Ellipsis, Plus, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useBlocker, useParams, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { MemoryBrowseResult, MemoryRecord } from "@pi-science/contracts";
import { Button, EmptyState, ErrorState, inputClass } from "../../components/ui/controls";
import { useFeedback } from "../../components/feedback/feedback-context";
import { WorkspacePage, WorkspacePageHeader } from "../../components/layout/WorkspacePage";
import {
  MemoryBrowseControls,
  type MemoryFilter,
} from "../../components/memory/MemoryBrowseControls";
import { ProjectArchives } from "../../components/memory/ProjectArchives";
import { MemoryDialog } from "../../components/memory/MemoryDialog";
import { MemoryEditor, type MemoryDraft } from "../../components/memory/MemoryEditor";
import { MemoryHistory, type MemoryHistoryData } from "../../components/memory/MemoryHistory";
import { MemoryRecordCard } from "../../components/memory/MemoryRecordCard";
import { MemoryReviewRecord } from "../../components/memory/MemoryReviewRecord";
import { MemoryRunCard, type MemoryRun } from "../../components/memory/MemoryRunCard";
import { IconButton } from "../../components/ui/Icon";
import { MemoryRequestError, memoryRequest, useMemorySummary } from "../../lib/memory";
import { useUiStore } from "../../lib/ui";

type Proposal = {
  id: string;
  expectedRevision: number;
  contentHash: string;
  status: string;
  candidate: MemoryRecord;
  current?: MemoryRecord;
  reason: string;
  runId?: string;
};
type Edit =
  | { type: "new" }
  | { type: "record"; record: MemoryRecord }
  | { type: "proposal"; proposal: Proposal };
type Reviews = { records: MemoryRecord[]; proposals: Proposal[] };

const version = (record: MemoryRecord) => ({
  id: record.id,
  expectedRevision: record.revision,
  contentHash: record.contentHash,
});
const proposalVersion = (proposal: Proposal) => ({
  expectedRevision: proposal.expectedRevision,
  contentHash: proposal.contentHash,
});

export function MemoryPage() {
  const { cwd = "" } = useParams();
  return <WorkspaceMemory key={cwd} cwd={cwd} />;
}

function WorkspaceMemory({ cwd }: { cwd: string }) {
  const { t } = useTranslation();
  const { confirm, toast } = useFeedback();
  const [showArchives, setShowArchives] = useState(false);
  const reportArchiveError = useCallback((message: string | null) => {
    if (message) toast(message, "error");
  }, [toast]);
  const client = useQueryClient();
  const openSettings = useUiStore((state) => state.openSettings);
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const scope = params.get("scope");
  const status = params.get("status");
  const filter: MemoryFilter =
    status === "archived"
      ? "archived"
      : status === "pending_review"
        ? "pending"
        : scope === "project" || scope === "profile"
          ? scope
          : "all";
  const requestedPage = Number(params.get("page"));
  const page =
    Number.isInteger(requestedPage) && requestedPage > 0 && requestedPage <= 1000000
      ? requestedPage
      : 1;
  const [editing, setEditing] = useState<Edit>();
  const [selected, setSelected] = useState<MemoryRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<{ record: MemoryRecord; data?: MemoryHistoryData }>();
  const [runsOpen, setRunsOpen] = useState(false);
  const [runFilter, setRunFilter] = useState<string>();
  const leavingWithEditor = useRef(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    editing !== undefined && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (blocker.state !== "blocked") {
      leavingWithEditor.current = false;
      return;
    }
    if (leavingWithEditor.current) return;
    leavingWithEditor.current = true;
    void confirm({
      title: t("memory.leaveTitle"),
      message: t("memory.leaveMessage"),
      confirmLabel: t("memory.leaveDiscard"),
      destructive: true,
    }).then((approved) => {
      leavingWithEditor.current = false;
      if (approved) blocker.proceed();
      else blocker.reset();
    });
  }, [blocker, confirm, t]);
  const browse = new URLSearchParams({ q, page: String(page) });
  if (filter === "profile" || filter === "project") browse.set("scope", filter);
  if (filter === "pending") browse.set("pending", "true");
  if (filter === "archived") browse.set("status", "archived");

  const memoryKey = ["memory", cwd];
  const summary = useMemorySummary(cwd);
  const projectId = summary.data?.projectId;
  const records = useQuery({
    queryKey: [...memoryKey, "records", browse.toString()],
    queryFn: () => memoryRequest<MemoryBrowseResult>(cwd, "/records?" + browse.toString()),
    refetchInterval: 15000,
  });
  const reviews = useQuery({
    queryKey: [...memoryKey, "reviews"],
    queryFn: () => memoryRequest<Reviews>(cwd, "/reviews"),
    refetchInterval: 15000,
  });
  const runs = useQuery({
    queryKey: [...memoryKey, "runs"],
    queryFn: () => memoryRequest<{ runs: MemoryRun[] }>(cwd, "/background-runs"),
    refetchInterval: runsOpen ? 2000 : false,
    enabled: runsOpen,
  });
  const pending = reviews.data ? reviews.data.records.length + reviews.data.proposals.length : reviews.isError ? null : undefined;
  const filteredProposals = (reviews.data?.proposals ?? []).filter((proposal) => {
    if (runFilter) return proposal.runId === runFilter;
    if (filter === "archived" || page !== 1) return false;
    if ((filter === "profile" || filter === "project") && proposal.candidate.scope !== filter)
      return false;
    return (proposal.candidate.title + "\n" + proposal.candidate.body)
      .toLowerCase()
      .includes(q.trim().toLowerCase());
  });

  function browseTo(next: MemoryFilter, search = q, nextPage = 1) {
    const nextParams = new URLSearchParams();
    if (search) nextParams.set("q", search);
    if (next === "project" || next === "profile") nextParams.set("scope", next);
    if (next === "pending" || next === "archived")
      nextParams.set("status", next === "pending" ? "pending_review" : "archived");
    if (nextPage > 1) nextParams.set("page", String(nextPage));
    setParams(nextParams, { replace: true });
    setRunFilter(undefined);
  }

  async function mutate<T = { proposal?: Proposal }>(
    path: string,
    method = "POST",
    data?: unknown,
  ) {
    setBusy(true);
    setError("");
    try {
      const result = await memoryRequest<T>(cwd, path, method, data);
      await client.invalidateQueries({ queryKey: ["memory"] });
      return result;
    } catch (cause) {
      if (
        cause instanceof MemoryRequestError &&
        cause.status === 409 &&
        method === "PATCH" &&
        editing
      ) {
        setError(t("memory.editConflict"));
        await client.invalidateQueries({ queryKey: memoryKey });
      } else {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  async function save(content: MemoryDraft, record?: MemoryRecord, proposal?: Proposal) {
    const result = proposal
      ? await mutate(`/dream/proposals/${proposal.id}`, "PATCH", {
          ...proposalVersion(proposal),
          content,
        })
      : record
        ? await mutate(`/records/${record.id}`, "PATCH", { ...version(record), content })
        : await mutate("/records", "POST", { content });
    if (result) {
      setEditing(undefined);
      toast(t(result.proposal ? "memory.submittedForReview" : "memory.saved"), "success");
    }
  }

  async function pin(record: MemoryRecord) {
    const key = [...memoryKey, "records", browse.toString()];
    const before = client.getQueryData<MemoryBrowseResult>(key);
    client.setQueryData<MemoryBrowseResult>(
      key,
      (data) =>
        data && {
          ...data,
          records: data.records.map((item) =>
            item.id === record.id ? { ...item, pinned: !record.pinned } : item,
          ),
        },
    );
    const result = await mutate(`/records/${record.id}`, "PATCH", {
      ...version(record),
      pinned: !record.pinned,
    });
    if (!result && before) client.setQueryData(key, before);
  }

  async function archive(items: MemoryRecord[]) {
    const result =
      items.length === 1
        ? await mutate<{ record: MemoryRecord }>(
            `/records/${items[0]!.id}/archive`,
            "POST",
            version(items[0]!),
          )
        : await mutate<{ records: MemoryRecord[] }>("/records/archive", "POST", {
            records: items.map(version),
          });
    if (!result) return;
    const archived = "records" in result ? result.records : [result.record];
    setSelected((old) => old.filter((record) => !items.some((item) => item.id === record.id)));
    toast(t("memory.archivedCount", { count: archived.length }), "success", {
      label: t("memory.undo"),
      onClick: () => {
        void Promise.allSettled(
          archived.map((record) =>
            memoryRequest(cwd, `/records/${record.id}/restore`, "POST", version(record)),
          ),
        ).then(async (results) => {
          await client.invalidateQueries({ queryKey: ["memory"] });
          const failure = results.find((item) => item.status === "rejected");
          if (failure?.status === "rejected") toast(String(failure.reason), "error");
        });
      },
    });
  }

  async function deleteRecord(record: MemoryRecord) {
    if (
      await confirm({
        title: t("memory.delete"),
        message: t("memory.deleteConfirm"),
        confirmLabel: t("memory.delete"),
        destructive: true,
      })
    )
      await mutate(`/records/${record.id}`, "DELETE", version(record));
  }

  async function openHistory(record: MemoryRecord) {
    setHistory({ record });
    try {
      const data = await memoryRequest<MemoryHistoryData>(cwd, `/records/${record.id}/history`);
      setHistory((current) => (current?.record.id === record.id ? { record, data } : current));
    } catch (cause) {
      setHistory(undefined);
      setError(String(cause));
    }
  }

  async function exportRecords() {
    try {
      const data = await memoryRequest(cwd, "/export");
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = "memory-export.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(String(cause));
    }
  }

  const filteredRecords = runFilter ? [] : (records.data?.records ?? []);
  const visible =
    editing?.type === "record" && !filteredRecords.some((record) => record.id === editing.record.id)
      ? [...filteredRecords, editing.record]
      : filteredRecords;
  const proposals =
    editing?.type === "proposal" &&
    !filteredProposals.some((proposal) => proposal.id === editing.proposal.id)
      ? [...filteredProposals, editing.proposal]
      : filteredProposals;
  const currentPage = records.data?.page ?? page;
  const pages = records.data?.totalPages ?? 1;
  const renderRecord = (record: MemoryRecord) =>
    editing?.type === "record" && editing.record.id === record.id ? (
      <MemoryEditor
        key={record.id}
        record={editing.record}
        cwd={cwd}
        projectId={projectId}
        busy={busy}
        save={(content) => void save(content, editing.record)}
        cancel={() => setEditing(undefined)}
      />
    ) : (
      <MemoryRecordCard
        key={record.id}
        record={record}
        cwd={cwd}
        projectId={projectId}
        busy={busy}
        selected={selected.some((item) => item.id === record.id)}
        onSelect={() =>
          setSelected((old) =>
            old.some((item) => item.id === record.id)
              ? old.filter((item) => item.id !== record.id)
              : old.length < 100
                ? [...old, record]
                : old,
          )
        }
        onEdit={() => setEditing({ type: "record", record })}
        onPin={() => void pin(record)}
        onArchive={() => void archive([record])}
        onRestore={() => void mutate(`/records/${record.id}/restore`, "POST", version(record))}
        onDelete={() => void deleteRecord(record)}
        onHistory={() => void openHistory(record)}
        onApprove={() => void mutate(`/records/${record.id}/approve`, "POST", version(record))}
        onReject={() => void mutate(`/records/${record.id}/reject`, "POST", version(record))}
      />
    );

  return (
    <WorkspacePage
      fixedHeader={
        <div className="space-y-4">
          <WorkspacePageHeader title={t("memory.title")} />
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-0 flex-[1_1_16rem]">
              <Search
                size={16}
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
              />
              <input
                type="search"
                className={inputClass + " w-full pl-9 max-md:text-base"}
                aria-label={t("memory.search")}
                placeholder={t("memory.search")}
                maxLength={500}
                value={q}
                onChange={(event) => browseTo(filter, event.target.value)}
              />
            </label>
            <button
              type="button"
              aria-label={t("memory.newRecord")}
              onClick={() => setEditing({ type: "new" })}
              className="inline-flex h-control shrink-0 items-center gap-2 rounded-input bg-text px-3 text-ui-label font-medium text-bg transition-opacity hover:opacity-90"
            >
              <Plus size={15} aria-hidden="true" />
              {t("memory.newRecord")}
            </button>
            <DropdownMenu
              placement="below"
              alignment="end"
              menuWidth={192}
              renderTrigger={(triggerProps) => (
                <IconButton {...triggerProps} icon={Ellipsis} label={t("common.moreActions")} />
              )}
            >
              <DropdownMenuItem label={t("memory.browse.archived")} onClick={() => browseTo("archived")} />
              <DropdownMenuItem
                label={t("memory.organize")}
                isDisabled={busy}
                onClick={() => {
                  void mutate("/dream/run").then((result) => {
                    if (result) setRunsOpen(true);
                  });
                }}
              />
              <DropdownMenuItem label={t("memory.archives")} onClick={() => setShowArchives(true)} />
              <DropdownMenuItem label={t("memory.runHistory")} onClick={() => setRunsOpen(true)} />
              <DropdownMenuItem label={t("memory.export")} onClick={() => void exportRecords()} />
              <DropdownMenuItem label={t("memory.openSettings")} onClick={() => openSettings(cwd, "memory")} />
            </DropdownMenu>
          </div>
          <MemoryBrowseControls filter={filter} pending={pending} onChange={browseTo} />
        </div>
      }
    >
      <div className="space-y-4">
        {summary.data?.reauthorizationRequired && (
          <div className="flex flex-wrap items-center gap-3 rounded-card border border-faint p-4">
            <p role="status" className="min-w-0 flex-1 text-ui-label text-muted">
              {t("memory.reauthorizationRequired")}
            </p>
            <Button onClick={() => openSettings(cwd, "memory")}>{t("memory.openSettings")}</Button>
          </div>
        )}
        {runFilter && (
          <Button onClick={() => setRunFilter(undefined)}>
            {t("memory.backToList")}
          </Button>
        )}
        {(proposals.length > 0 ||
          visible.some(
            (record) => record.status === "pending_review" || record.status === "needs_review",
          )) && <p className="text-ui-caption text-muted">{t("memory.approvalMeaning")}</p>}
        {!!selected.length && (
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() => void archive(selected)}
            >
              {t("memory.archiveSelected", { count: selected.length })}
            </Button>
            <Button onClick={() => setSelected([])}>
              {t("memory.clearSelection")}
            </Button>
          </div>
        )}
        {error && <p role="alert" className="text-error-text">{error}</p>}
        {([
          ["records", records],
          ["reviews", reviews],
        ] as const).map(([section, query]) => query.isError && (
          <ErrorState key={section} retry={() => void query.refetch()} retryLabel={t("common.retry")} busy={query.isFetching}>
            {t("common.loadFailed", { section: t(`memory.${section}`) })}
            {query.data && <p>{t("common.refreshFailed")}</p>}
          </ErrorState>
        ))}
        {editing?.type === "new" && (
          <MemoryEditor
            cwd={cwd}
            projectId={projectId}
            busy={busy}
            save={(content) => void save(content)}
            cancel={() => setEditing(undefined)}
          />
        )}
        {records.isPending && <p role="status">{t("common.loading")}</p>}
        {records.isSuccess && reviews.isSuccess && !visible.length && !proposals.length && (
          runFilter ? (
            <EmptyState title={t("memory.noSuggestions")} compact />
          ) : q.trim() ? (
            <EmptyState title={t("memory.noMatches")} description={t("memory.noMatchesDescription")} />
          ) : filter === "pending" ? (
            <EmptyState title={t("memory.emptyPending")} description={t("memory.emptyPendingDescription")} />
          ) : filter === "archived" ? (
            <EmptyState title={t("memory.emptyArchived")} description={t("memory.emptyArchivedDescription")} />
          ) : filter === "profile" ? (
            <EmptyState title={t("memory.emptyProfile")} description={t("memory.emptyProfileDescription")} />
          ) : filter === "project" ? (
            <EmptyState title={t("memory.emptyProject")} description={t("memory.emptyProjectDescription")} />
          ) : (
            <EmptyState title={t("memory.noRecords")} description={t("memory.noRecordsDescription")} />
          )
        )}
        {(proposals.length > 0 || visible.length > 0) && (
          <div className="divide-y divide-faint overflow-hidden rounded-card border border-border bg-surface-raised">
            {proposals.map((proposal) =>
              editing?.type === "proposal" && editing.proposal.id === proposal.id ? (
                <MemoryEditor
                  key={proposal.id}
                  record={editing.proposal.candidate}
                  cwd={cwd}
                  projectId={projectId}
                  busy={busy}
                  save={(content) => void save(content, undefined, editing.proposal)}
                  cancel={() => setEditing(undefined)}
                />
              ) : (
                <MemoryReviewRecord
                  key={proposal.id}
                  record={proposal.candidate}
                  current={proposal.current}
                  reason={proposal.reason}
                  cwd={cwd}
                  projectId={projectId}
                  busy={busy}
                  stale={proposal.status === "stale_proposal"}
                  onEdit={() => setEditing({ type: "proposal", proposal })}
                  onAccept={() =>
                    void mutate(
                      `/dream/proposals/${proposal.id}/accept`,
                      "POST",
                      proposalVersion(proposal),
                    )
                  }
                  onIgnore={() =>
                    void mutate(
                      `/dream/proposals/${proposal.id}/reject`,
                      "POST",
                      proposalVersion(proposal),
                    )
                  }
                />
              ),
            )}
            {visible.map(renderRecord)}
          </div>
        )}
        {!runFilter && pages > 1 && (
          <nav
            aria-label={t("memory.pagination")}
            className="flex flex-wrap items-center gap-3 text-ui-label"
          >
            <Button
              disabled={currentPage <= 1}
              onClick={() => browseTo(filter, q, currentPage - 1)}
            >
              {t("memory.previousPage")}
            </Button>
            <span>{t("memory.pageInfo", { page: currentPage, pages })}</span>
            <Button
              disabled={currentPage >= pages}
              onClick={() => browseTo(filter, q, currentPage + 1)}
            >
              {t("memory.nextPage")}
            </Button>
          </nav>
        )}
      </div>
      {showArchives && (
        <MemoryDialog title={t("memory.archives")} close={() => setShowArchives(false)} size="wide">
          <ProjectArchives cwd={cwd} onError={reportArchiveError} />
        </MemoryDialog>
      )}
      {history && (
        <MemoryDialog title={t("memory.history")} close={() => setHistory(undefined)}>
          {history.data ? (
            <MemoryHistory cwd={cwd} current={history.record} data={history.data} />
          ) : (
            <p role="status">{t("common.loading")}</p>
          )}
        </MemoryDialog>
      )}
      {runsOpen && (
        <MemoryDialog title={t("memory.runHistory")} close={() => setRunsOpen(false)}>
          <div className="space-y-2 p-3">
            {runs.isPending && <p role="status">{t("common.loading")}</p>}
            {(error || runs.error) && (
              <p role="alert" className="text-error-text">
                {error || String(runs.error)}
              </p>
            )}
            {runs.data?.runs.length === 0 && <p>{t("memory.noRuns")}</p>}
            {runs.data?.runs.map((run) => (
              <MemoryRunCard
                key={run.id}
                run={run}
                busy={busy}
                stop={() => void mutate(`/dream/runs/${run.id}/cancel`)}
                retry={() => void mutate(`/background-runs/${run.id}/retry`)}
                review={() => {
                  setRunFilter(run.id);
                  setRunsOpen(false);
                }}
                apply={() =>
                  void mutate<{ applied: number }>(`/dream/runs/${run.id}/apply`).then((result) => {
                    if (result)
                      toast(t("memory.appliedCount", { count: result.applied }), "success");
                  })
                }
              />
            ))}
          </div>
        </MemoryDialog>
      )}
    </WorkspacePage>
  );
}
