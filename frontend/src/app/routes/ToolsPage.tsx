import { Suspense, lazy, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router-dom";
import { Kbd } from "@astryxdesign/core/Kbd";
import { ArrowLeft, LayoutGrid, Search } from "lucide-react";
import { WorkspacePage, WorkspacePageHeader } from "../../components/layout/WorkspacePage";
import { SubagentSettings } from "../../components/settings/SubagentSettings";
import { inputClass } from "../../components/ui/controls";
import { cn, useUiStore } from "../../lib/ui";
import { useWorkspaceCwd } from "../../lib/workspace";
import { TOOL_SECTIONS, isToolSection, matchesToolQuery, type ToolSection, type ToolSectionDefinition } from "./tool-sections";
import { TOOLS_OVERVIEW_VIEW, readToolsView, writeToolsView } from "./tool-view-preference";
import { useToolSummaries, type ToolSectionSummary } from "./useToolSummaries";

const SkillsTab = lazy(() => import("../../components/settings/SkillsTab").then((module) => ({ default: module.SkillsTab })));
const MCPTab = lazy(() => import("../../components/settings/MCPTab").then((module) => ({ default: module.MCPTab })));
const EnvironmentSettings = lazy(() => import("../../components/settings/EnvironmentSettings").then((module) => ({ default: module.EnvironmentSettings })));

const QUICK_ACTION_KEYS: Record<ToolSection, string> = {
  agents: "tools.quick.agents",
  skills: "tools.quick.skills",
  mcp: "tools.quick.mcp",
  environment: "tools.quick.environment",
};

const railRowClass = (active: boolean) => cn(
  "relative w-full rounded-input px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
  active
    ? "bg-surface-selected text-text before:absolute before:left-0 before:top-2.5 before:h-4 before:w-[3px] before:rounded-r-full before:bg-accent before:content-['']"
    : "text-muted hover:bg-surface-hover hover:text-text",
);

const chipClass = (active: boolean) => cn(
  "inline-flex shrink-0 items-center gap-1.5 rounded-input border px-2.5 py-1.5 text-ui-label transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
  active ? "border-border bg-surface-selected font-medium text-text" : "border-transparent text-muted hover:bg-surface-hover hover:text-text",
);

const quickActionClass = "inline-flex min-h-8 items-center rounded-input px-2 text-ui-caption font-medium text-link transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

function formatCount(summary: ToolSectionSummary): string {
  if (summary.state === "loading") return "…";
  if (summary.state === "error" || summary.count === null) return "—";
  return String(summary.count);
}

/** First-phase Research Hub: a category directory over the capability managers
 *  that already exist in Settings, with real inventory in the rail and cards.
 *  The managers own their data, dialogs, and mutation paths. */
export function ToolsPage() {
  const cwd = useWorkspaceCwd();
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawSection = searchParams.get("section");
  const section = isToolSection(rawSection) ? rawSection : null;
  const availableSections = useMemo(
    () => cwd ? TOOL_SECTIONS : TOOL_SECTIONS.filter((item) => item.id !== "agents"),
    [cwd],
  );
  const active = section ? availableSections.find((item) => item.id === section) : undefined;
  const summaries = useToolSummaries(cwd);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previousSection = useRef(section);
  const restoredFor = useRef<string | null>(null);
  const openSettings = useUiStore((state) => state.openSettings);

  // A bare `/tools` entry restores the category last used in this workspace.
  // Explicit `?section=` links always win, and `?section=overview` is a real
  // destination so "All research tools" never bounces back to the category.
  useEffect(() => {
    const scope = cwd ?? "global";
    if (restoredFor.current === scope) return;
    restoredFor.current = scope;
    if (rawSection !== null) return;
    const saved = readToolsView(cwd);
    if (!saved) return;
    if (saved !== TOOLS_OVERVIEW_VIEW && (!isToolSection(saved) || !availableSections.some((item) => item.id === saved))) return;
    if (saved !== TOOLS_OVERVIEW_VIEW) previousSection.current = saved;
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("section", saved);
      return next;
    }, { replace: true });
  }, [availableSections, cwd, rawSection, setSearchParams]);

  useEffect(() => {
    if (rawSection === TOOLS_OVERVIEW_VIEW) writeToolsView(cwd, TOOLS_OVERVIEW_VIEW);
    else if (section && availableSections.some((item) => item.id === section)) writeToolsView(cwd, section);
  }, [availableSections, cwd, rawSection, section]);

  useEffect(() => {
    if (previousSection.current === section) return;
    previousSection.current = section;
    requestAnimationFrame(() => {
      if (section) headingRef.current?.focus();
      else searchRef.current?.focus();
    });
  }, [section]);

  useEffect(() => {
    if (section) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.key !== "/") return;
      if (document.querySelector('[role="dialog"]')) return;
      const target = event.target as HTMLElement | null;
      if (target && typeof target.closest === "function" && target.closest("input, textarea, select, [contenteditable='true']")) return;
      if (!searchRef.current) return;
      event.preventDefault();
      searchRef.current.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [section]);

  const openSection = (id: ToolSection) => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("section", id);
      return next;
    });
  };

  const closeSection = () => {
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("section", TOOLS_OVERVIEW_VIEW);
      return next;
    });
  };

  const selectSection = (id: ToolSection | null) => {
    if (id) openSection(id);
    else closeSection();
  };

  const visibleSections = availableSections.filter((item) => matchesToolQuery(item, query, t));

  return (
    <WorkspacePage width="wide">
      <div className="@container">
        <ToolsHeader cwd={cwd} />
        <div className="mt-5 flex flex-col gap-5 @4xl:flex-row @4xl:gap-6">
          <aside className="hidden w-[212px] shrink-0 @4xl:block" data-tool-rail="">
            <div className="@4xl:sticky @4xl:top-4">
              <ToolRail sections={availableSections} section={section} summaries={summaries} onSelect={selectSection} />
            </div>
          </aside>
          <div className="min-w-0 flex-1">
            <ToolChips sections={availableSections} section={section} summaries={summaries} onSelect={selectSection} />
            {active ? (
              <ToolDetail
                active={active}
                summary={summaries[active.id]}
                cwd={cwd}
                headingRef={headingRef}
                onClose={closeSection}
                onOpenMcp={() => openSection("mcp")}
              />
            ) : (
              <ToolOverview
                sections={visibleSections}
                total={availableSections.length}
                summaries={summaries}
                query={query}
                onQueryChange={setQuery}
                searchRef={searchRef}
                onOpen={openSection}
                onWebAccess={() => openSettings(cwd, "web-search")}
              />
            )}
          </div>
        </div>
      </div>
    </WorkspacePage>
  );
}

function ToolsHeader({ cwd }: { cwd: string | null }) {
  const { t } = useTranslation();
  if (cwd) {
    return (
      <WorkspacePageHeader
        title={t("tools.title")}
        description={t("tools.description")}
        actions={<span className="inline-flex min-h-7 items-center rounded-full border border-border bg-surface-raised px-2.5 text-ui-micro font-medium text-muted">{t("tools.scope.currentProject")}</span>}
      />
    );
  }
  return (
    <header className="flex flex-col gap-3 border-b border-faint pb-4 md:flex-row md:items-start md:justify-between">
      <div className="min-w-0 max-md:pl-10">
        <Link to="/" className="mb-1.5 inline-flex min-h-7 items-center gap-1.5 rounded-input pr-2 text-ui-label font-medium text-accent transition-colors hover:bg-surface-hover [@media(pointer:coarse)]:min-h-11">
          <ArrowLeft size={14} />
          {t("tools.backToProjects")}
        </Link>
        <h1 className="text-[20px] font-semibold leading-7 tracking-[-0.02em] text-text">{t("tools.title")}</h1>
        <div className="mt-1 max-w-[65ch] text-ui-label leading-5 text-muted md:overflow-hidden md:text-ellipsis md:whitespace-nowrap">{t("tools.description")}</div>
      </div>
      <span className="inline-flex min-h-7 shrink-0 items-center rounded-full border border-border bg-surface-raised px-2.5 text-ui-micro font-medium text-muted">{t("tools.scope.allProjects")}</span>
    </header>
  );
}

function ToolRail({
  sections,
  section,
  summaries,
  onSelect,
}: {
  sections: ToolSectionDefinition[];
  section: ToolSection | null;
  summaries: Record<ToolSection, ToolSectionSummary>;
  onSelect: (id: ToolSection | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <nav aria-label={t("tools.categories")} className="flex flex-col gap-0.5">
      <button type="button" aria-current={!section ? "page" : undefined} onClick={() => onSelect(null)} className={railRowClass(!section)}>
        <span className="flex items-center gap-2">
          <LayoutGrid size={15} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate text-ui-label font-medium">{t("tools.overview")}</span>
        </span>
      </button>
      {sections.map((item) => {
        const summary = summaries[item.id];
        return (
          <button
            key={item.id}
            type="button"
            data-tool-rail={item.id}
            aria-current={section === item.id ? "page" : undefined}
            onClick={() => onSelect(item.id)}
            className={railRowClass(section === item.id)}
          >
            <span className="flex items-center gap-2">
              <item.icon size={15} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-ui-label">{t(item.titleKey)}</span>
              <span className="shrink-0 text-ui-micro tabular-nums text-muted">{formatCount(summary)}</span>
            </span>
            <span className="mt-0.5 block truncate pl-[23px] text-[11px] leading-4 text-muted">{summary.shortHint}</span>
          </button>
        );
      })}
    </nav>
  );
}

function ToolChips({
  sections,
  section,
  summaries,
  onSelect,
}: {
  sections: ToolSectionDefinition[];
  section: ToolSection | null;
  summaries: Record<ToolSection, ToolSectionSummary>;
  onSelect: (id: ToolSection | null) => void;
}) {
  const { t } = useTranslation();
  return (
    <nav aria-label={t("tools.categories")} data-tool-chips="" className="flex items-center gap-1 overflow-x-auto pb-1 @4xl:hidden">
      <button type="button" aria-current={!section ? "page" : undefined} onClick={() => onSelect(null)} className={chipClass(!section)}>
        {t("tools.overview")}
      </button>
      {sections.map((item) => (
        <button
          key={item.id}
          type="button"
          aria-current={section === item.id ? "page" : undefined}
          onClick={() => onSelect(item.id)}
          className={chipClass(section === item.id)}
        >
          <item.icon size={14} />
          <span>{t(item.titleKey)}</span>
          <span className="tabular-nums text-ui-micro text-muted">{formatCount(summaries[item.id])}</span>
        </button>
      ))}
    </nav>
  );
}

function ToolOverview({
  sections,
  total,
  summaries,
  query,
  onQueryChange,
  searchRef,
  onOpen,
  onWebAccess,
}: {
  sections: ToolSectionDefinition[];
  total: number;
  summaries: Record<ToolSection, ToolSectionSummary>;
  query: string;
  onQueryChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  onOpen: (id: ToolSection) => void;
  onWebAccess: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="@container">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <label className="relative block w-full max-w-[420px] flex-1">
          <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            aria-label={t("tools.search")}
            placeholder={t("tools.search")}
            className={`${inputClass} w-full pl-9 pr-10`}
          />
          <span className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 sm:block">
            <Kbd keys="/" />
          </span>
        </label>
        <p role="status" className="text-ui-caption text-muted">{t("tools.results", { shown: sections.length, total })}</p>
      </div>
      {sections.length > 0 ? (
        <ul role="list" data-tool-cards="" className="mt-4 grid list-none gap-3 @xl:grid-cols-2 @4xl:grid-cols-3">
          {sections.map((item) => (
            <li key={item.id} className="min-w-0">
              <ToolCard item={item} summary={summaries[item.id]} onOpen={() => onOpen(item.id)} onWebAccess={onWebAccess} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="mt-6 rounded-card border border-dashed border-border px-4 py-8 text-center">
          <p role="status" className="text-ui-label text-muted">{t("tools.noMatches")}</p>
          <button type="button" onClick={() => onQueryChange("")} className={`${quickActionClass} mt-2`}>{t("tools.clearSearch")}</button>
        </div>
      )}
    </div>
  );
}

function ToolCard({
  item,
  summary,
  onOpen,
  onWebAccess,
}: {
  item: ToolSectionDefinition;
  summary: ToolSectionSummary;
  onOpen: () => void;
  onWebAccess: () => void;
}) {
  const { t } = useTranslation();
  const descriptionId = `tool-section-description-${item.id}`;
  return (
    <article className="flex h-full flex-col rounded-card border border-border bg-surface-raised transition-colors hover:border-accent/40">
      <button
        type="button"
        onClick={onOpen}
        aria-describedby={descriptionId}
        className="group flex flex-1 flex-col items-start gap-2.5 rounded-t-card p-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
      >
        <span className="flex w-full items-start justify-between gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-input bg-surface-selected text-accent" aria-hidden="true">
            <item.icon size={17} />
          </span>
          <span className="text-ui-micro tabular-nums text-muted">{formatCount(summary)}</span>
        </span>
        <span className="text-ui-body font-semibold text-text">{t(item.titleKey)}</span>
        <span id={descriptionId} className="text-ui-caption leading-relaxed text-muted">{t(item.descriptionKey)}</span>
        <span className="text-[11px] leading-4 text-muted">{summary.hint}</span>
      </button>
      <div className="flex flex-wrap items-center gap-1 border-t border-faint px-2.5 py-2">
        {item.id === "environment" && (
          <button type="button" onClick={onWebAccess} className={quickActionClass}>{t("tools.quick.web")}</button>
        )}
        <button type="button" onClick={onOpen} className={`${quickActionClass} ml-auto`}>{t(QUICK_ACTION_KEYS[item.id])}</button>
      </div>
    </article>
  );
}

function ToolDetail({
  active,
  summary,
  cwd,
  headingRef,
  onClose,
  onOpenMcp,
}: {
  active: ToolSectionDefinition;
  summary: ToolSectionSummary;
  cwd: string | null;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onClose: () => void;
  onOpenMcp: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section className="pt-1" aria-labelledby="tools-section-title">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-faint pb-3">
        <button
          type="button"
          onClick={onClose}
          className="-ml-2 inline-flex min-h-8 items-center gap-1.5 rounded-input px-2 text-ui-label font-medium text-link transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11"
        >
          <ArrowLeft size={14} />
          {t("tools.all")}
        </button>
        <span aria-hidden="true" className="text-ui-caption text-muted">/</span>
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-input bg-surface-selected text-accent" aria-hidden="true">
          <active.icon size={14} />
        </span>
        <h2 id="tools-section-title" ref={headingRef} tabIndex={-1} className="text-ui-body font-semibold text-text outline-none">
          {t(active.titleKey)}
        </h2>
        <p className="ml-auto text-ui-caption text-muted">{summary.hint}</p>
      </div>
      <div className="mt-4">
        <Suspense fallback={<p role="status" className="py-4 text-ui-label text-muted">{t("common.loading")}</p>}>
          {active.id === "agents" && <SubagentSettings workspaceCwd={cwd} />}
          {active.id === "skills" && <SkillsTab workspaceCwd={cwd} />}
          {active.id === "mcp" && <MCPTab workspaceCwd={cwd} />}
          {active.id === "environment" && <EnvironmentPanel cwd={cwd} onOpenMcp={onOpenMcp} />}
        </Suspense>
      </div>
    </section>
  );
}

/** Software and environment entry: built-in capability guidance plus the
 *  existing environment manager. Web search remains a Settings concern, so its
 *  link opens the current Settings dialog instead of duplicating that form. */
function EnvironmentPanel({ cwd, onOpenMcp }: { cwd: string | null; onOpenMcp: () => void }) {
  const { t } = useTranslation();
  const openSettings = useUiStore((state) => state.openSettings);
  return (
    <div className="space-y-5">
      <section className="settings-studio-card rounded-card p-5">
        <h3 className="text-ui-body font-semibold text-text">{t("settings.capabilities.builtinTitle")}</h3>
        <p className="mt-2 text-ui-caption leading-relaxed text-muted">{t("settings.capabilities.builtinDescription")}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => openSettings(cwd, "web-search")}
            className="min-h-9 rounded-input px-3 text-ui-caption font-medium text-link transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            {t("settings.webSearch.title")}
          </button>
          <button
            type="button"
            onClick={onOpenMcp}
            className="min-h-9 rounded-input px-3 text-ui-caption font-medium text-link transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          >
            {t("settings.capabilities.manageMcp")}
          </button>
        </div>
      </section>
      <EnvironmentSettings workspaceCwd={cwd} />
    </div>
  );
}
