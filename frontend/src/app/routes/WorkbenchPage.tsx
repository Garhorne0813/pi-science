import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useBeforeUnload, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, PanelsTopLeft, Plus } from "lucide-react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Spinner } from "@astryxdesign/core/Spinner";
import { apiRequest } from "@/lib/client/api";
import { registerNavigationGuard } from "@/lib/navigation-guard";
import { useRequiredWorkspaceCwd } from "@/lib/workspace";
import { useResearchReturnTarget } from "@/components/sidebar/workspace-navigation";
import { WorkspacePage, WorkspacePageHeader } from "@/components/layout/WorkspacePage";
import { Dialog, DialogHeaderInset, Layout, LayoutContent, LayoutFooter } from "@/components/ui/Dialog";
import { ErrorState } from "@/components/ui/controls";
import ScientificWorkbench, { type WorkbenchEditState } from "@/components/inspector/science/Workbench";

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
  const newHref = `${root}/workbench/new`;
  return (
    <WorkspacePage>
      <WorkspacePageHeader
        title={t("science.listTitle")}
        description={t("science.listDescription")}
        actions={
          <Link
            to={newHref}
            className="inline-flex h-control items-center gap-1.5 rounded-input bg-text px-3 text-ui-label font-medium text-bg transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Plus size={14} aria-hidden="true" />
            {t("science.new")}
          </Link>
        }
      />
      {failed ? (
        <div className="mt-6">
          <ErrorState retry={load} retryLabel={t("common.retry")} busy={false}>
            {t("science.listLoadFailed")}
          </ErrorState>
        </div>
      ) : boards === null ? (
        <div className="mt-8 text-ui-label text-muted">
          <Spinner size="sm" shade="subtle" label={t("science.listLoading")} />
        </div>
      ) : boards.length === 0 ? (
        <div className="mt-6 rounded-card border border-faint bg-surface-raised px-4 py-10">
          <EmptyState
            icon={
              <span className="flex h-10 w-10 items-center justify-center rounded-input bg-surface-2 text-muted ring-1 ring-inset ring-border">
                <PanelsTopLeft size={19} strokeWidth={1.75} aria-hidden="true" />
              </span>
            }
            title={t("science.listEmpty")}
            description={t("science.listEmptyHint")}
            actions={
              <Link
                to={newHref}
                className="mt-2 inline-flex h-primary items-center gap-2 rounded-input bg-text px-4 text-ui-label font-medium text-bg transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Plus size={15} aria-hidden="true" />
                {t("science.createWorkbench")}
              </Link>
            }
          />
        </div>
      ) : (
        <ul className="m-0 mt-5 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 xl:grid-cols-3">
          {boards.map((board) => (
            <li key={board.id} className="min-w-0">
              <Link
                to={`${root}/workbench/${board.id}`}
                className="group flex h-full min-h-[80px] items-center gap-3 rounded-card border border-border bg-surface-raised p-3.5 outline-none transition-[border-color,background-color] duration-fast ease-standard hover:border-strong hover:bg-surface focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-input bg-surface-2 text-muted ring-1 ring-inset ring-border">
                  <PanelsTopLeft size={17} strokeWidth={1.75} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui-label font-semibold text-text">{board.title}</span>
                  <span className="mt-1 block font-mono text-ui-caption text-muted">
                    {"v" + board.revision + " · " + board.id.slice(0, 8)}
                  </span>
                </span>
                <ArrowRight size={15} aria-hidden="true" className="shrink-0 text-muted transition-transform duration-fast group-hover:translate-x-0.5 group-hover:text-text" />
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
  useBeforeUnload(useCallback((event) => {
    if (editRef.current?.dirty || editRef.current?.busy) {
      event.preventDefault();
      event.returnValue = "";
    }
  }, []));
  const committedNavigation = (id: string) => {
    if (id === boardId) return;
    // Called only after a successful save or confirmed deletion.
    bypass.current = true;
    try { void navigate(id ? `${root}/${id}` : root, { replace: true }); }
    finally { bypass.current = false; }
  };
  // ProjectsLayout owns the single router blocker; pages resolve route exits
  // through the shared navigation guard registry.
  const leaveResolve = useRef<((allow: boolean) => void) | null>(null);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const closeLeavePrompt = useCallback((allow: boolean) => {
    const resolve = leaveResolve.current;
    leaveResolve.current = null;
    setLeaveOpen(false);
    resolve?.(allow);
  }, []);
  useEffect(() => registerNavigationGuard({
    id: "workbench-board-exit",
    shouldBlock: ({ current, next }) =>
      !bypass.current &&
      (current.pathname !== next.pathname || current.search !== next.search) &&
      Boolean(editRef.current?.dirty || editRef.current?.busy),
    resolve: () => new Promise<boolean>((resolve) => {
      leaveResolve.current?.(false);
      leaveResolve.current = resolve;
      setLeaveOpen(true);
    }),
  }), []);
  useEffect(() => () => {
    leaveResolve.current?.(false);
    leaveResolve.current = null;
  }, []);
  const saveAndLeave = async () => {
    if (leaving || !editRef.current) return;
    setLeaving(true);
    try { if (await editRef.current.save()) closeLeavePrompt(true); }
    finally { setLeaving(false); }
  };
  const data = {
    variant: "workbench" as const,
    cwd,
    boardId: boardId === "new" ? undefined : boardId,
    title: t("science.title"),
    token: "workbench-" + boardId,
  };
  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-col bg-bg">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-faint bg-surface px-3 text-ui-label">
        <Link
          to={root}
          className="inline-flex h-7 items-center gap-1.5 rounded-input px-1.5 text-ui-label font-medium text-accent transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          <ArrowLeft size={14} aria-hidden="true" />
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
      {leaveOpen && (
        <Dialog
          isOpen
          onOpenChange={(open) => {
            if (!open && !leaving) closeLeavePrompt(false);
          }}
          purpose="form"
          role="alertdialog"
          width={480}
          maxHeight="90dvh"
          padding={0}
          className="overflow-hidden"
        >
          <Layout
            header={
              <DialogHeaderInset
                title={t("science.leaveTitle")}
                hasDivider
                onOpenChange={(open) => {
                  if (!open && !leaving) closeLeavePrompt(false);
                }}
              />
            }
            content={
              <LayoutContent className="px-5 py-4">
                <p className="m-0 text-ui-label leading-relaxed text-muted">{t("science.leaveDescription")}</p>
                {edit?.error && (
                  <p role="alert" className="mt-3 mb-0 rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">
                    {edit.error}
                  </p>
                )}
              </LayoutContent>
            }
            footer={
              <LayoutFooter hasDivider className="px-5 py-4">
                <div className="flex w-full flex-wrap items-center justify-end gap-2">
                  <AstryxButton
                    variant="secondary"
                    label={t("science.continueEditing")}
                    data-autofocus=""
                    isDisabled={leaving}
                    onClick={() => closeLeavePrompt(false)}
                  />
                  <AstryxButton
                    variant="destructive"
                    label={t("science.discardLeave")}
                    isDisabled={Boolean(edit?.busy) || leaving}
                    onClick={() => closeLeavePrompt(true)}
                  />
                  <AstryxButton
                    variant="primary"
                    label={t("science.saveLeave")}
                    isLoading={leaving}
                    isDisabled={!edit?.canSave || leaving}
                    onClick={() => { void saveAndLeave(); }}
                  />
                </div>
              </LayoutFooter>
            }
          />
        </Dialog>
      )}
    </div>
  );
}
