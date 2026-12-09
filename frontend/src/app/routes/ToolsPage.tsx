import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Bot, Boxes, Search, Unplug, WandSparkles, type LucideIcon } from "lucide-react";
import { WorkspacePage, WorkspacePageHeader } from "../../components/layout/WorkspacePage";
import { SubagentSettings } from "../../components/settings/SubagentSettings";
import { inputClass } from "../../components/ui/controls";
import { useUiStore } from "../../lib/ui";
import { useRequiredWorkspaceCwd } from "../../lib/workspace";

const SkillsTab = lazy(() => import("../../components/settings/SkillsTab").then((module) => ({ default: module.SkillsTab })));
const MCPTab = lazy(() => import("../../components/settings/MCPTab").then((module) => ({ default: module.MCPTab })));
const EnvironmentSettings = lazy(() => import("../../components/settings/EnvironmentSettings").then((module) => ({ default: module.EnvironmentSettings })));

export type ToolSection = "agents" | "skills" | "mcp" | "environment";

const TOOL_SECTIONS: {
  id: ToolSection;
  titleKey: string;
  descriptionKey: string;
  icon: LucideIcon;
  keywords: string[];
}[] = [
  {
    id: "agents",
    titleKey: "settings.subagents.title",
    descriptionKey: "tools.section.agents",
    icon: Bot,
    keywords: ["agent", "agents", "subagent", "subagents", "delegation", "智能体", "子智能体", "代理", "委派"],
  },
  {
    id: "skills",
    titleKey: "skills.title",
    descriptionKey: "tools.section.skills",
    icon: WandSparkles,
    keywords: ["skill", "skills", "import", "dependency", "validation", "技能", "导入", "依赖", "校验"],
  },
  {
    id: "mcp",
    titleKey: "settings.mcp",
    descriptionKey: "tools.section.mcp",
    icon: Unplug,
    keywords: ["mcp", "connector", "connectors", "authentication", "permission", "tool", "连接器", "认证", "权限", "工具"],
  },
  {
    id: "environment",
    titleKey: "settings.environments",
    descriptionKey: "tools.section.environment",
    icon: Boxes,
    keywords: ["environment", "environments", "compute", "kernel", "software", "capability", "capabilities", "web search", "环境", "计算", "内核", "软件", "能力", "网页搜索"],
  },
];

function isToolSection(value: string | null): value is ToolSection {
  return TOOL_SECTIONS.some((section) => section.id === value);
}

function matchesQuery(
  section: (typeof TOOL_SECTIONS)[number],
  query: string,
  t: (key: string) => string,
): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return true;
  return [t(section.titleKey), t(section.descriptionKey), ...section.keywords]
    .some((value) => value.toLocaleLowerCase().includes(normalized));
}

/** First-phase Research Hub: a category directory over the capability managers
 *  that already exist in Settings. The page reuses those managers instead of
 *  duplicating their data, dialogs, or mutation paths. */
export function ToolsPage() {
  const cwd = useRequiredWorkspaceCwd();
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawSection = searchParams.get("section");
  const section = isToolSection(rawSection) ? rawSection : null;
  const active = section ? TOOL_SECTIONS.find((item) => item.id === section) : undefined;
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previousSection = useRef(section);

  useEffect(() => {
    if (previousSection.current === section) return;
    previousSection.current = section;
    requestAnimationFrame(() => {
      if (section) headingRef.current?.focus();
      else searchRef.current?.focus();
    });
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
      next.delete("section");
      return next;
    });
  };

  const visibleSections = TOOL_SECTIONS.filter((item) => matchesQuery(item, query, t));

  return (
    <WorkspacePage>
      <div className="mx-auto w-full max-w-[980px]">
        <WorkspacePageHeader title={t("tools.title")} description={t("tools.description")} />
        {active ? (
          <section className="pt-5" aria-labelledby="tools-section-title">
            <button
              type="button"
              onClick={closeSection}
              className="-ml-2 mb-3 inline-flex min-h-8 items-center gap-1.5 rounded-input px-2 text-ui-label font-medium text-link transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11"
            >
              <ArrowLeft size={14} />
              {t("tools.all")}
            </button>
            <div className="flex items-start gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-input bg-surface-selected text-accent" aria-hidden="true">
                <active.icon size={18} />
              </span>
              <div className="min-w-0">
                <h2 id="tools-section-title" ref={headingRef} tabIndex={-1} className="text-[18px] font-semibold leading-6 tracking-[-0.01em] text-text outline-none">
                  {t(active.titleKey)}
                </h2>
                <p className="mt-1 max-w-[70ch] text-ui-label leading-5 text-muted">{t(active.descriptionKey)}</p>
              </div>
            </div>
            <div className="mt-5">
              <Suspense fallback={<p role="status" className="py-4 text-ui-label text-muted">{t("common.loading")}</p>}>
                {active.id === "agents" && <SubagentSettings workspaceCwd={cwd} />}
                {active.id === "skills" && <SkillsTab workspaceCwd={cwd} />}
                {active.id === "mcp" && <MCPTab workspaceCwd={cwd} />}
                {active.id === "environment" && <EnvironmentPanel cwd={cwd} onOpenMcp={() => openSection("mcp")} />}
              </Suspense>
            </div>
          </section>
        ) : (
          <div className="pt-5">
            <label className="relative block max-w-[420px]">
              <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label={t("tools.search")}
                placeholder={t("tools.search")}
                className={`${inputClass} w-full pl-9`}
              />
            </label>
            {visibleSections.length > 0 ? (
              <ul role="list" className="mt-4 grid list-none gap-3 sm:grid-cols-2">
                {visibleSections.map((item) => (
                  <li key={item.id} className="min-w-0">
                    <button
                      type="button"
                      onClick={() => openSection(item.id)}
                      aria-describedby={`tool-section-description-${item.id}`}
                      className="group flex h-full w-full flex-col items-start gap-2.5 rounded-card border border-border bg-surface-raised p-4 text-left transition-colors hover:border-accent/40 hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                    >
                      <span className="flex h-9 w-9 items-center justify-center rounded-input bg-surface-selected text-accent" aria-hidden="true">
                        <item.icon size={17} />
                      </span>
                      <span className="text-ui-body font-semibold text-text">{t(item.titleKey)}</span>
                      <span id={`tool-section-description-${item.id}`} className="text-ui-caption leading-relaxed text-muted">{t(item.descriptionKey)}</span>
                      <span className="mt-auto inline-flex items-center gap-1 pt-1 text-ui-label font-medium text-link">
                        {t("tools.open")}
                        <ArrowRight size={14} className="transition-transform group-hover:translate-x-0.5" />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status" className="mt-6 text-ui-label text-muted">{t("tools.noMatches")}</p>
            )}
          </div>
        )}
      </div>
    </WorkspacePage>
  );
}

/** Software and environment entry: built-in capability guidance plus the
 *  existing environment manager. Web search remains a Settings concern, so its
 *  link opens the current Settings dialog instead of duplicating that form. */
function EnvironmentPanel({ cwd, onOpenMcp }: { cwd: string; onOpenMcp: () => void }) {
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
