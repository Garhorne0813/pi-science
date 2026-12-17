import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, PanelsTopLeft } from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { useRequiredWorkspaceCwd } from "@/lib/workspace";
import { WorkspacePage, WorkspacePageHeader } from "@/components/layout/WorkspacePage";
import ScientificWorkbench from "@/components/inspector/science/Workbench";
import { EmptyState, ErrorState } from "@/components/ui/controls";

type Summary = { id: string; revision: number; title: string };

export function WorkbenchListPage() {
  const { t } = useTranslation();
  const cwd = useRequiredWorkspaceCwd();
  const [boards, setBoards] = useState<Summary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    void apiRequest<Summary[]>("/api/workbenches?" + new URLSearchParams({ cwd }))
      .then((items) => setBoards(items))
      .catch(() => {
        setBoards([]);
        setFailed(true);
      });
  }, [cwd]);
  useEffect(load, [load]);
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  return (
    <WorkspacePage>
      <WorkspacePageHeader title={t("science.listTitle")} description={t("science.listDescription")} />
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
  const data = {
    variant: "workbench" as const,
    cwd,
    boardId,
    title: t("science.title"),
    token: "workbench-" + boardId,
  };
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-bg">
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
          <ScientificWorkbench data={data} />
        </div>
      </div>
    </div>
  );
}
