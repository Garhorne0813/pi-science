import type { ReactNode } from "react";
import { Brain, Compass, FlaskConical, PanelsTopLeft, Settings } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useUiStore } from "../../lib/ui";
import { preloadSettingsContent } from "../settings/settings-loading";
import { useMemorySummary } from "../../lib/memory";
import { WorkspaceSessionList } from "./WorkspaceSessionList";
import { closeSidebarOnNarrow, useNewWorkspaceConversation, useResearchReturnTarget } from "./workspace-navigation";

export function SidebarMainArea({ cwd, renderSessions }: {
  cwd: string;
  renderSessions?: () => ReactNode;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const settingsOpen = useUiStore(state => state.settingsOpen);
  const newConversation = useNewWorkspaceConversation(cwd);
  const { data: memorySummary } = useMemorySummary(cwd);
  const pendingMemoryCount = Number(memorySummary?.pendingCount) || 0;
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  const memoryPath = `${root}/memory`;
  const memoryActive = location.pathname === memoryPath;
  const toolsPath = `${root}/tools`;
  const toolsActive = location.pathname === toolsPath;
  const researchReturn = useResearchReturnTarget(cwd);
  const linkClass = "flex h-nav items-center gap-2 rounded-input px-2 text-ui-label text-muted transition-colors hover:bg-surface-hover hover:text-text";
  const selectedClass = "bg-surface-selected font-medium text-text before:absolute before:left-0 before:h-4 before:w-[3px] before:rounded-r-full before:bg-accent before:content-[''] [&_svg]:text-accent";
  const memoryLabel = t("nav.knowledge");
  const memoryAccessibleLabel = pendingMemoryCount
    ? `${memoryLabel} (${t("sidebar.pendingKnowledge", { count: pendingMemoryCount })})`
    : memoryLabel;

  return <section className="flex min-h-0 flex-1 flex-col">
    <nav aria-label={t("shell.primaryNav")} className="mb-2.5 flex shrink-0 flex-col gap-0.5 border-b border-faint pb-2.5">
      <button
        type="button"
        onClick={() => newConversation()}
        className={`${linkClass} w-full text-left font-medium text-text`}
      >
        <Compass size={15} />
        <span className="min-w-0 flex-1 truncate">{t("conversation.newSession")}</span>
      </button>
      <button
        type="button"
        aria-label={memoryAccessibleLabel}
        aria-current={memoryActive ? "page" : undefined}
        onClick={() => {
          if (memoryActive) navigate(researchReturn.to, { state: researchReturn.state });
          else navigate(memoryPath);
          closeSidebarOnNarrow();
        }}
        className={`${linkClass} relative w-full text-left ${memoryActive ? selectedClass : ""}`}
      >
        <Brain size={15} />
        <span className="min-w-0 flex-1 truncate">{memoryLabel}</span>
        {pendingMemoryCount > 0 && <span aria-hidden="true" className="flex min-w-5 items-center justify-center rounded-full bg-accent-fill px-1.5 text-ui-micro font-medium tabular-nums text-accent-fg">{pendingMemoryCount}</span>}
      </button>
      <button
        type="button"
        aria-label={t("nav.tools")}
        aria-current={toolsActive ? "page" : undefined}
        onClick={() => {
          if (toolsActive) navigate(researchReturn.to, { state: researchReturn.state });
          else navigate(toolsPath);
          closeSidebarOnNarrow();
        }}
        className={`${linkClass} relative w-full text-left ${toolsActive ? selectedClass : ""}`}
      >
        <FlaskConical size={15} />
        <span className="min-w-0 flex-1 truncate">{t("nav.tools")}</span>
      </button>
      <button
        type="button"
        aria-current={location.pathname === `${root}/workbench` || location.pathname.startsWith(`${root}/workbench/`) ? "page" : undefined}
        onClick={() => { navigate(`${root}/workbench`); closeSidebarOnNarrow(); }}
        className={`${linkClass} relative w-full text-left ${location.pathname === `${root}/workbench` || location.pathname.startsWith(`${root}/workbench/`) ? selectedClass : ""}`}
      >
        <PanelsTopLeft size={15} />
        <span className="min-w-0 flex-1 truncate">{t("nav.workbenches")}</span>
      </button>
    </nav>
    <div className="mb-1.5 px-1.5"><span className="text-[12px] font-medium leading-4 text-muted">{t("sidebar.conversations")}</span></div>
    <div className="min-h-0 flex-1 overflow-hidden">{renderSessions ? renderSessions() : <WorkspaceSessionList cwd={cwd} />}</div>
    <div className="mt-2 shrink-0 border-t border-faint pt-2">
      <button type="button" aria-expanded={settingsOpen} onClick={() => { preloadSettingsContent(); useUiStore.getState().openSettings(cwd); closeSidebarOnNarrow(); }} onPointerEnter={preloadSettingsContent} onFocus={preloadSettingsContent} className={`${linkClass} w-full text-left`}><Settings size={15} />{t("nav.settings")}</button>
    </div>
  </section>;
}
