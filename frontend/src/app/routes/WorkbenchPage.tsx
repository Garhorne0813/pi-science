import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useBlocker, useBeforeUnload, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, PanelsTopLeft } from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { useRequiredWorkspaceCwd } from "@/lib/workspace";
import { useResearchReturnTarget } from "@/components/sidebar/workspace-navigation";
import { WorkspacePage, WorkspacePageHeader } from "@/components/layout/WorkspacePage";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import ScientificWorkbench, { type WorkbenchEditState } from "@/components/inspector/science/Workbench";
import { EmptyState, ErrorState } from "@/components/ui/controls";

type Summary = { id: string; revision: number; title: string };

export function WorkbenchListPage() {
  const { t } = useTranslation();
  const cwd = useRequiredWorkspaceCwd();
  const [boards, setBoards] = useState<Summary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    request.current?.abort();
    const abort = new AbortController();
    request.current = abort;
    setBoards(null);
    setFailed(false);
    void apiRequest<Summary[]>("/api/workbenches?" + new URLSearchParams({ cwd }), { signal: abort.signal })
      .then((items) => { if (!abort.signal.aborted) setBoards(items); })
      .catch(() => {
        if (abort.signal.aborted) return;
        setBoards([]);
        setFailed(true);
      });
  }, [cwd]);
  useEffect(() => { load(); return () => request.current?.abort(); }, [load]);
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  return (
    <WorkspacePage>
      <WorkspacePageHeader title={t("science.listTitle")} description={t("science.listDescription")} actions={<Link className="rounded-input bg-accent px-3 py-2 text-ui-label font-medium text-white" to={`${root}/workbench/new`}>{t("science.new")}</Link>} />
      {failed ? (
        <div className="mt-6">
          <ErrorState retry={load} retryLabel={t("common.retry")} busy={false}>
            {t("science.listLoadFailed")}
          </ErrorState>
        </div>
      ) : boards === null ? (
        <div role="status" className="mt-6 text-ui-label text-muted">
          {t("science.listLoading")}
        </div>
      ) : boards.length === 0 ? (
        <div className="mt-6">
          <EmptyState>{t("science.listEmpty")}</EmptyState>
        </div>
      ) : (
        <ul className="m-0 mt-6 grid list-none grid-cols-1 gap-3 p-0 md:grid-cols-2">
          {boards.map((board) => (
            <li key={board.id} className="min-w-0">
              <Link
                to={`${root}/workbench/${board.id}`}
                className="group flex min-h-[88px] items-start gap-3 rounded-card border border-border bg-surface-raised p-4 outline-none transition-[border-color,box-shadow] duration-fast ease-standard hover:border-accent-border hover:shadow-card focus-visible:ring-2 focus-visible:ring-accent"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-input bg-accent-soft text-accent">
                  <PanelsTopLeft size={17} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-label font-semibold text-text">{board.title}</span>
                  <span className="mt-1 block text-ui-caption text-muted">v{board.revision}</span>
                </span>
                <ArrowRight size={16} className="mt-1 shrink-0 text-muted transition-colors group-hover:text-accent" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </WorkspacePage>
  );
}

export function WorkbenchBoardPage() {
  const { t } = useTranslation();
  const cwd = useRequiredWorkspaceCwd();
  const { boardId = "" } = useParams();
  const navigate = useNavigate();
  const target = useResearchReturnTarget(cwd);
  const root = `/workspace/${encodeURIComponent(cwd)}/workbench`;
  const editRef = useRef<WorkbenchEditState | null>(null);
  const [edit, setEdit] = useState<WorkbenchEditState | null>(null);
  const report = useCallback((state: WorkbenchEditState) => { editRef.current = state; setEdit(state); }, []);
  const bypass = useRef(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    !bypass.current && currentLocation.pathname !== nextLocation.pathname &&
    Boolean(editRef.current?.dirty || editRef.current?.busy));
  useBeforeUnload(useCallback((event) => {
    if (editRef.current?.dirty || editRef.current?.busy) {
      event.preventDefault();
      event.returnValue = "";
    }
  }, []));
  const committedNavigation = (id: string) => {
    if (id === boardId) return;
    // Called only after a successful save or confirmed deletion.
    if (blocker.state === "blocked") return;
    bypass.current = true;
    try { void navigate(id ? `${root}/${id}` : root, { replace: true }); }
    finally { bypass.current = false; }
  };
  const [leaving, setLeaving] = useState(false);
  const data = {
    variant: "workbench" as const,
    cwd,
    boardId: boardId === "new" ? undefined : boardId,
    title: t("science.title"),
    token: "workbench-" + boardId,
  };
  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-col bg-bg">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-faint px-2 text-ui-label">
        <Link
          to={`/workspace/${encodeURIComponent(cwd)}/workbench`}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-input pr-2 text-ui-label font-medium text-accent hover:bg-surface-2"
        >
          <ArrowLeft size={15} />
          {t("science.allWorkbenches")}
        </Link>
      </div>
      <div className="min-h-0 flex-1">
        <div data-variant="workbench" className="h-full min-h-0 bg-surface">
          <ScientificWorkbench key={cwd + ":" + boardId} data={data} onEditState={report} quoteSessionId={target.sessionId}
            onNavigate={(id) => { void navigate(`${root}/${id}`); }}
            onSaved={committedNavigation}
            onQuote={(sessionId) => { void navigate(target.sessionId === sessionId ? target.to : `/workspace/${encodeURIComponent(cwd)}/session/${encodeURIComponent(sessionId)}`, { state: target.state }); }} />
        </div>
      </div>
      {blocker.state === "blocked" && (
        <div role="alertdialog" aria-modal="true" aria-label={t("science.leaveTitle")} className="absolute inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-card border border-border bg-surface p-4 shadow-card">
            <h2 className="font-semibold">{t("science.leaveTitle")}</h2>
            <p className="mt-2 text-ui-label">{t("science.leaveDescription")}</p>
            {edit?.error && <p role="alert" className="mt-2 text-error-text">{edit.error}</p>}
            <div className="mt-4 flex flex-wrap gap-2">
              <AstryxButton label={t("science.saveLeave")} isDisabled={!edit?.canSave || leaving} onClick={async () => {
                setLeaving(true);
                try { if (await editRef.current?.save()) blocker.proceed(); }
                finally { setLeaving(false); }
              }} />
              <AstryxButton variant="secondary" label={t("science.discardLeave")} isDisabled={Boolean(edit?.busy) || leaving} onClick={() => blocker.proceed()} />
              <AstryxButton variant="secondary" label={t("science.continueEditing")} isDisabled={leaving} onClick={() => blocker.reset()} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
