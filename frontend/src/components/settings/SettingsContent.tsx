import type { SettingsSection } from "../../lib/settings/settings-sections";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Activity, Blocks, BookOpen, Boxes, BrainCircuit, ChevronLeft, ChevronRight, ServerCog, Settings2, ShieldCheck, FolderOpen, Globe2, Laptop, Unplug, UserRound, WandSparkles, X, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn, useUiStore } from "../../lib/ui";
import { useSettingsDraft } from "./settings-draft";
import { settingsApi } from "../../lib/settings";
import type { SettingsConfig } from "../../lib/settings";
import { GeneralTab } from "./GeneralTab";
import { Icon, IconButton } from "../ui/Icon";

const ComputeSettings = lazy(() => import("./ComputeSettings").then((module) => ({ default: module.ComputeSettings })));
const CapabilitiesTab = lazy(() => import("./CapabilitiesTab").then((module) => ({ default: module.CapabilitiesTab })));
const AIModelsTab = lazy(() => import("./models/AIModelsTab").then((module) => ({ default: module.AIModelsTab })));
const AgentTab = lazy(() => import("./agent/AgentTab").then((module) => ({ default: module.AgentTab })));
const MCPTab = lazy(() => import("./MCPTab").then((module) => ({ default: module.MCPTab })));
const SkillsTab = lazy(() => import("./SkillsTab").then((module) => ({ default: module.SkillsTab })));
const EnvironmentSettings = lazy(() => import("./EnvironmentSettings").then((module) => ({ default: module.EnvironmentSettings })));
const NetworkTab = lazy(() => import("./NetworkTab").then((module) => ({ default: module.NetworkTab })));
const MemoryTab = lazy(() => import("./MemoryTab").then(module=>({default:module.MemoryTab})));
const ProgressTab = lazy(() => import("./ProgressTab").then((module) => ({ default: module.ProgressTab })));

const WebSearchTab = lazy(() => import("./WebSearchTab").then((module) => ({ default: module.WebSearchTab })));

type Tab = SettingsSection;

const GROUP_STARTS: Partial<Record<Tab, string>> = { general: "settings.redesign.workbench", skills: "settings.redesign.capabilities", environments: "settings.redesign.computeGroup" };

type SettingsScope = "device" | "global" | "workspace" | "mixed";

const TABS: { id: Tab; labelKey: string; titleKey: string; icon: LucideIcon; scope: SettingsScope }[] = [
  { id: "general", labelKey: "settings.general", titleKey: "settings.general", icon: Settings2, scope: "device" },
  { id: "models", labelKey: "settings.models.title", titleKey: "settings.models.title", icon: BrainCircuit, scope: "global" },
  { id: "agent", labelKey: "settings.agent.title", titleKey: "settings.agent.title", icon: UserRound, scope: "global" },
  { id: "memory", labelKey: "memory.title", titleKey: "memory.title", icon: BookOpen, scope: "global" },
  { id: "progress", labelKey: "settings.progress.nav", titleKey: "settings.progress.nav", icon: Activity, scope: "device" },
  { id: "skills", labelKey: "skills.title", titleKey: "skills.title", icon: WandSparkles, scope: "mixed" },
  { id: "capabilities", labelKey: "settings.capabilities.title", titleKey: "settings.capabilities.title", icon: Blocks, scope: "mixed" },
  { id: "web-search", labelKey: "settings.webSearch.title", titleKey: "settings.webSearch.title", icon: Globe2, scope: "global" },
  { id: "network", labelKey: "settings.network.title", titleKey: "settings.network.title", icon: ShieldCheck, scope: "global" },
  { id: "mcp", labelKey: "settings.mcp", titleKey: "settings.mcpPage.title", icon: Unplug, scope: "mixed" },
  { id: "environments", labelKey: "settings.environments", titleKey: "settings.environments", icon: Boxes, scope: "mixed" },
  { id: "compute", labelKey: "settings.compute", titleKey: "settings.computePage.title", icon: ServerCog, scope: "workspace" },
];

/** Settings page content: vertical navigation on the left, active tab on the
 *  right. `scope` is the workspace cwd snapshot taken when the dialog opened
 *  (`null` = global settings); it must never read the live route context. */
export function SettingsContent({ scope, onClose }: { scope: string | null; onClose?: () => void }) {
  const { t } = useTranslation();
  const tab = useUiStore((state) => state.settingsSection);
  const changeTab = useUiStore((state) => state.setSettingsSection);
  const mobileMenuOpen = useUiStore((state) => state.settingsMobileMenuOpen);
  const setMobileMenuOpen = useUiStore((state) => state.setSettingsMobileMenuOpen);
  const { apiKeyInput, setApiKeyInput, showKey, setShowKey } = useSettingsDraft();
  const [config, setConfig] = useState<SettingsConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Keep MCP mounted once opened so leaving the tab cannot drop its mutation lock.
  const [openedMcp, setOpenedMcp] = useState(tab === "mcp");
  useEffect(() => {
    if (tab === "mcp") setOpenedMcp(true);
  }, [tab]);
  const needsModelConfig = tab === "agent";
  const requestId = useRef(0);
  useEffect(() => () => { requestId.current++; }, [scope]);
  const activeTab = TABS.find((item) => item.id === tab) ?? TABS[0];
  const effectiveScope = (activeTab.scope === "workspace" || activeTab.scope === "mixed") && !scope ? "global" : activeTab.scope;
  const scopeIcon = effectiveScope === "device" ? Laptop : effectiveScope === "workspace" || effectiveScope === "mixed" ? FolderOpen : Globe2;
  const scopeLabel = effectiveScope === "device" ? t("settings.scope.device") : effectiveScope === "workspace" ? t("settings.scope.currentProject") : effectiveScope === "mixed" ? t("settings.scope.sharedAndProject") : t("settings.scope.allProjects");

  useEffect(() => {
    if (/\/settings\/?$/.test(window.location.pathname)) {
      const url = new URL(window.location.href);
      url.searchParams.set("section", tab);
      window.history.replaceState(window.history.state, "", url);
    }
    // jsdom does not implement scrollTo; guard for tests and old browsers.
    scrollRef.current?.scrollTo?.({ top: 0 });
  }, [tab]);

  // Focus the newly activated tab after keyboard navigation; mouse clicks keep
  // the current focus point.
  const focusTab = (id: Tab) => {
    requestAnimationFrame(() => document.getElementById(`settings-tab-${id}`)?.focus());
  };

  const handleNavKeyDown = (event: React.KeyboardEvent) => {
    const order = TABS.map((item) => item.id);
    const index = order.indexOf(tab);
    let next: Tab | null = null;
    if (event.key === "ArrowDown") next = order[(index + 1) % order.length];
    else if (event.key === "ArrowUp") next = order[(index - 1 + order.length) % order.length];
    else if (event.key === "Home") next = order[0];
    else if (event.key === "End") next = order[order.length - 1];
    if (next) {
      event.preventDefault();
      changeTab(next);
      focusTab(next);
    }
  };

  const loadConfig = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const next = await settingsApi.config<SettingsConfig>(scope);
      if (id === requestId.current) setConfig(next);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (id === requestId.current) setError(message);
      throw e;
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [scope, setConfig, setError, setLoading]);

  useEffect(() => {
    if (needsModelConfig) void loadConfig().catch(() => undefined);
  }, [needsModelConfig, loadConfig]);

  const saveKey = async (provider: string) => {
    const key = apiKeyInput[provider]?.trim();
    if (!key) return;
    setSaving(provider);
    try {
      await settingsApi.saveApiKey(provider, key);
      setApiKeyInput((prev) => ({ ...prev, [provider]: "" }));
    } finally {
      setSaving(null);
    }
  };

  const deleteKey = async (provider: string) => {
    setSaving(provider);
    try {
      await settingsApi.deleteApiKey(provider);
    } finally {
      setSaving(null);
    }
  };

  const saveCompaction = async (enabled: boolean, thresholdPercent: number) => {
    setSaving("compaction");
    setError(null);
    try {
      await settingsApi.saveCompaction(enabled, thresholdPercent, scope);
      await loadConfig();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      setSaving(null);
    }
  };


  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      {/* Studio navigation column: full-width menu on mobile, elevated grouped
          control-center sidebar on desktop. */}
      <aside className={cn("min-w-0 flex-1 flex-col bg-sidebar px-3 py-4 md:flex md:w-[248px] md:flex-none md:border-r md:border-faint md:px-3.5 md:py-5", mobileMenuOpen ? "flex" : "hidden")}>
        <div className="flex items-center justify-between px-2.5 pb-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <img src="/favicon.png" alt="" className="h-7 w-7 shrink-0 rounded-small" />
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold leading-5 tracking-[-0.02em] text-text">{t("nav.settings")}</h2>
              <p className="truncate text-[11px] leading-4 text-muted">pi-science</p>
            </div>
          </div>
          <IconButton icon={X} label={t("common.close")} size="standard" className="h-8 w-8 rounded-full hover:bg-surface-hover md:hidden" data-settings-mobile-only="true" onClick={onClose} />
        </div>
        <nav role="tablist" aria-orientation="vertical" aria-label={t("nav.settings")} onKeyDown={handleNavKeyDown} className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-0.5">
          {TABS.map((item) => (
            <div key={item.id} className="shrink-0">
            {GROUP_STARTS[item.id] && <p role="presentation" className={cn("px-2.5 pb-1.5 text-[11.5px] font-medium text-muted", item.id !== "general" && "mt-4 border-t border-faint pt-3")}>{t(GROUP_STARTS[item.id]!)}</p>}
            <button
              type="button"
              role="tab"
              id={`settings-tab-${item.id}`}
              tabIndex={tab === item.id ? 0 : -1}
              aria-selected={tab === item.id}
              aria-controls="settings-tabpanel"
              aria-label={t(item.labelKey)}
              onClick={() => changeTab(item.id)}
              title={t(item.labelKey)}
              className={cn(
                "relative flex h-11 w-full shrink-0 items-center gap-3 rounded-card px-3 text-ui-label outline-none transition-[color,background-color,box-shadow] duration-fast ease-standard md:h-9 md:gap-2.5 md:rounded-input md:px-2.5",
                tab === item.id
                  ? "bg-surface-raised font-medium text-text shadow-sm md:before:absolute md:before:left-0 md:before:h-4 md:before:w-[3px] md:before:rounded-r-full md:before:bg-accent md:before:content-['']"
                  : "font-normal text-muted hover:bg-surface-hover hover:text-text",
              )}
            >
              <Icon icon={item.icon} size={17} className={cn("h-[17px] w-[17px] shrink-0 md:h-4 md:w-4", tab === item.id && "text-accent")} />
              <span className="min-w-0 flex-1 truncate text-left leading-4">{t(item.labelKey)}</span>
              <ChevronRight size={16} className="text-muted md:hidden" />
            </button>
            </div>
          ))}
        </nav>
      </aside>

      {/* Active tab on a soft studio canvas so inner cards pop cleanly. */}
      <div ref={scrollRef} id="settings-tabpanel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`} className={cn("settings-page settings-scroll settings-studio-canvas min-w-0 flex-1 overflow-y-auto", mobileMenuOpen && "hidden md:block")}>
        <div className="relative mx-auto flex min-h-full w-full max-w-[760px] flex-col md:px-8">
          <header className="sticky top-0 z-10 flex shrink-0 items-start justify-between gap-card border-b border-faint bg-surface/90 px-card py-4 backdrop-blur-md md:px-0 md:py-5">
            <div className="flex min-w-0 items-center gap-2">
              <IconButton icon={ChevronLeft} label={t("settings.backToSettings")} size="standard" className="h-8 w-8 rounded-full hover:bg-surface-hover md:hidden" data-settings-mobile-only="true" onClick={() => setMobileMenuOpen(true)} />
              <div className="min-w-0">
                <h1 id="settings-panel-title" className={cn("truncate text-[22px] font-semibold leading-7 tracking-[-0.03em] text-text", activeTab.labelKey === activeTab.titleKey && "md:sr-only")}>{t(activeTab.titleKey)}</h1>
                <p className="mt-1 flex items-center gap-1.5 text-ui-caption text-muted"><Icon icon={scopeIcon} size={13} className="shrink-0 text-accent" />{scopeLabel}</p>
              </div>
            </div>
            <IconButton
              icon={X}
              label={t("common.close")}
              size="standard"
              className="h-8 w-8 rounded-full hover:bg-surface-hover"
              onClick={onClose}
            />
          </header>
          <div className="min-h-0 flex-1 px-card py-5 md:px-0 md:py-6">
            <Suspense fallback={<div role="status" className="py-4 text-sm text-muted">{t("common.loading")}</div>}>
                {/* Network and Web Search own tab-local edits. Leaving either tab
                    discards unsubmitted form values; queued autosaves still flush. */}
                {tab === "web-search" && <WebSearchTab />}
                {tab === "network" && <NetworkTab />}
                {tab === "general" && <GeneralTab />}
                {tab === "models" && <AIModelsTab scope={scope} apiKeyInput={apiKeyInput} setApiKeyInput={setApiKeyInput} showKey={showKey} setShowKey={setShowKey} saving={saving} saveKey={saveKey} deleteKey={deleteKey} />}
                {tab === "agent" && <AgentTab config={config} saving={saving === "compaction"} onSave={saveCompaction} scope={scope} loading={loading} error={error} onRefreshContext={loadConfig} onOpenModels={() => { changeTab("models"); focusTab("models"); }} />}
                {tab === "memory" && <MemoryTab />}
                {tab === "progress" && <ProgressTab />}
                {tab === "skills" && <SkillsTab workspaceCwd={scope} />}
                {tab === "capabilities" && <CapabilitiesTab workspaceCwd={scope} onOpenWeb={() => { changeTab("web-search"); focusTab("web-search"); }} onOpenMcp={() => { changeTab("mcp"); focusTab("mcp"); }} />}
                {(openedMcp || tab === "mcp") && <div hidden={tab !== "mcp"}><MCPTab workspaceCwd={scope} active={tab === "mcp" && !mobileMenuOpen} /></div>}
                {tab === "compute" && <ComputeSettings workspaceCwd={scope} />}
                {tab === "environments" && <EnvironmentSettings workspaceCwd={scope} />}
            </Suspense>
          </div>
        </div>
      </div>
    </div>
  );
}
