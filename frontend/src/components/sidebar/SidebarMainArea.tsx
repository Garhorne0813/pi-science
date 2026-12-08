import { useEffect, useId, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { Activity, FileText, Inbox, Plus, Search, Settings } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useUiStore } from "../../lib/ui";
import { preloadSettingsContent } from "../settings/settings-loading";
import { conversationSessionId } from "../../lib/conversation/session-route";
import { useMemorySummary } from "../../lib/memory";
import { WorkspaceSessionList } from "./WorkspaceSessionList";
import { closeSidebarOnNarrow, useNewWorkspaceConversation, useWorkspaceSidebar } from "./workspace-navigation";

export function SidebarMainArea({ cwd, supportsFileTree = true, renderSessions }: {
  cwd: string;
  supportsFileTree?: boolean;
  renderSessions?: (query: string) => ReactNode;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const query = useWorkspaceSidebar(state => state.cwd === cwd ? state.query : "");
  const setQuery = useWorkspaceSidebar(state => state.setQuery);
  const settingsOpen = useUiStore(state => state.settingsOpen);
  const fileTreeVisible = useUiStore(state => supportsFileTree && state.inspectorOpen && state.fileTreeOpen);
  const setFileTreeOpen = useUiStore(state => state.setFileTreeOpen);
  const newConversation = useNewWorkspaceConversation(cwd);
  const { data: memorySummary } = useMemorySummary(cwd);
  const pendingMemoryCount = Number(memorySummary?.pendingCount) || 0;
  const searchId = useId();
  const currentSessionId = conversationSessionId(location.pathname);
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  const linkClass = "flex h-nav items-center gap-2 rounded-input px-2 text-ui-label text-muted transition-colors hover:bg-surface-hover hover:text-text";

  useEffect(() => {
    if (useWorkspaceSidebar.getState().cwd !== cwd) useWorkspaceSidebar.getState().showConversations(cwd);
  }, [cwd]);
  const routeLink = (to: string, current: boolean, icon: typeof Activity, label: string, count = 0, state?: { currentSessionId: string }) => {
    const Glyph = icon;
    const accessibleLabel = count ? `${label} (${t("sidebar.pendingKnowledge", { count })})` : label;
    return (
      <Link
        to={to}
        state={state}
        aria-label={accessibleLabel}
        aria-current={current ? "page" : undefined}
        onClick={closeSidebarOnNarrow}
        className={`${linkClass} relative ${current ? "bg-surface-selected font-medium text-text before:absolute before:left-0 before:h-4 before:w-[3px] before:rounded-r-full before:bg-accent before:content-[''] [&_svg]:text-accent" : ""}`}
      >
        <Glyph size={15} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count > 0 && <span aria-hidden="true" className="flex min-w-5 items-center justify-center rounded-full bg-accent-fill px-1.5 text-ui-micro font-medium tabular-nums text-accent-fg">{count}</span>}
      </Link>
    );
  };

  return <section className="flex min-h-0 flex-1 flex-col">
    <button
      type="button"
      onClick={() => newConversation()}
      className="mb-2.5 flex h-new-session shrink-0 items-center justify-center gap-2 rounded-input border border-border bg-surface-raised px-3 text-ui-label font-medium text-text transition-colors hover:bg-surface-hover active:bg-surface-selected"
    >
      <Plus size={15} className="text-muted" />
      {t("conversation.newSession")}
    </button>
    <nav aria-label={t("shell.primaryNav")} className="mb-2.5 flex shrink-0 flex-col gap-0.5 border-b border-faint pb-2.5">
      <button
        type="button"
        aria-pressed={fileTreeVisible}
        onClick={() => { setFileTreeOpen(!fileTreeVisible); closeSidebarOnNarrow(); }}
        className={`${linkClass} relative w-full text-left ${fileTreeVisible ? "bg-surface-selected font-medium text-text before:absolute before:left-0 before:h-4 before:w-[3px] before:rounded-r-full before:bg-accent before:content-[''] [&_svg]:text-accent" : ""}`}
      >
        <FileText size={15} /><span className="min-w-0 flex-1 truncate">{t("nav.files")}</span>
      </button>
      {routeLink(`${root}/memory`, location.pathname === `${root}/memory`, Inbox, t("nav.knowledge"), pendingMemoryCount)}
      {routeLink(`${root}/runs`, location.pathname === `${root}/runs`, Activity, t("sidebar.runs"), 0, currentSessionId ? { currentSessionId } : undefined)}
    </nav>
    <div className="mb-1.5 px-1.5"><span className="text-[12px] font-medium leading-4 text-muted">{t("sidebar.conversations")}</span></div>
    <label className="mb-2.5 flex h-9 shrink-0 items-center gap-2 rounded-input bg-surface-2 px-2.5 text-muted transition-[background-color,box-shadow] duration-fast ease-standard focus-within:bg-surface-raised focus-within:shadow-sm">
      <Search size={14} aria-hidden="true" />
      <input type="search" aria-label={t("sidebar.search")} aria-describedby={searchId} placeholder={t("sidebar.searchPlaceholder")} value={query} onChange={event => setQuery(cwd, event.target.value)} className="min-w-0 flex-1 bg-transparent text-ui-label text-text outline-none placeholder:text-muted/80" />
    </label>
    <span id={searchId} className="sr-only">{t("sidebar.searchScope")}</span>
    <div className="min-h-0 flex-1 overflow-hidden">{renderSessions ? renderSessions(query) : <WorkspaceSessionList cwd={cwd} query={query} />}</div>
    <div className="mt-2 shrink-0 border-t border-faint pt-2">
      <button type="button" aria-expanded={settingsOpen} onClick={() => { preloadSettingsContent(); useUiStore.getState().openSettings(cwd); closeSidebarOnNarrow(); }} onPointerEnter={preloadSettingsContent} onFocus={preloadSettingsContent} className={`${linkClass} w-full text-left`}><Settings size={15} />{t("nav.settings")}</button>
    </div>
  </section>;
}
