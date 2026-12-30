import type { SettingsSection } from "../../lib/settings/settings-sections";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  BookOpen,
  BrainCircuit,
  ChevronRight,
  ServerCog,
  Settings2,
  ShieldCheck,
  FolderOpen,
  Globe2,
  Laptop,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn, useUiStore } from "../../lib/ui";
import { useSettingsDraft } from "./settings-draft";
import { settingsApi } from "../../lib/settings";
import type { SettingsConfig } from "../../lib/settings";
import { GeneralTab } from "./GeneralTab";
import { Icon } from "../ui/Icon";
import { SettingsFrame, SettingsLoading } from "./SettingsFrame";

const ComputeSettings = lazy(() =>
  import("./ComputeSettings").then((module) => ({ default: module.ComputeSettings })),
);
const AIModelsTab = lazy(() =>
  import("./models/AIModelsTab").then((module) => ({ default: module.AIModelsTab })),
);
const AgentTab = lazy(() =>
  import("./agent/AgentTab").then((module) => ({ default: module.AgentTab })),
);
const HostGrantsTab = lazy(() =>
  import("./HostGrantsTab").then((module) => ({ default: module.HostGrantsTab })),
);
const NetworkTab = lazy(() =>
  import("./NetworkTab").then((module) => ({ default: module.NetworkTab })),
);
const MemoryTab = lazy(() =>
  import("./MemoryTab").then((module) => ({ default: module.MemoryTab })),
);
const ProgressTab = lazy(() =>
  import("./ProgressTab").then((module) => ({ default: module.ProgressTab })),
);

const WebSearchTab = lazy(() =>
  import("./WebSearchTab").then((module) => ({ default: module.WebSearchTab })),
);

type Tab = SettingsSection;

const GROUP_STARTS: Partial<Record<Tab, string>> = {
  general: "settings.navigation.preferences",
  models: "settings.navigation.research",
  "web-search": "settings.redesign.connections",
  compute: "settings.redesign.computeGroup",
};

const SCOPES = {
  device: { icon: Laptop, label: "settings.scope.device" },
  global: { icon: Globe2, label: "settings.scope.allProjects" },
  workspace: { icon: FolderOpen, label: "settings.scope.currentProject" },
  mixed: { icon: FolderOpen, label: "settings.scope.sharedAndProject" },
  serverDirectory: { icon: ServerCog, label: "settings.scope.serverDirectory" },
};

type SettingsScope = keyof typeof SCOPES;

const TABS: {
  id: Tab;
  labelKey: string;
  titleKey: string;
  icon: LucideIcon;
  scope: SettingsScope;
}[] = [
  {
    id: "general",
    labelKey: "settings.general",
    titleKey: "settings.general",
    icon: Settings2,
    scope: "device",
  },
  {
    id: "progress",
    labelKey: "settings.progress.nav",
    titleKey: "settings.progress.nav",
    icon: Activity,
    scope: "global",
  },
  {
    id: "models",
    labelKey: "settings.models.title",
    titleKey: "settings.models.title",
    icon: BrainCircuit,
    scope: "global",
  },
  {
    id: "agent",
    labelKey: "settings.agent.title",
    titleKey: "settings.agent.title",
    icon: UserRound,
    scope: "mixed",
  },
  {
    id: "memory",
    labelKey: "memory.title",
    titleKey: "memory.title",
    icon: BookOpen,
    scope: "global",
  },
  {
    id: "web-search",
    labelKey: "settings.webSearch.title",
    titleKey: "settings.webSearch.title",
    icon: Globe2,
    scope: "global",
  },
  {
    id: "network",
    labelKey: "settings.network.title",
    titleKey: "settings.network.title",
    icon: ShieldCheck,
    scope: "global",
  },
  {
    id: "host-grants",
    labelKey: "settings.hostGrants.title",
    titleKey: "settings.hostGrants.title",
    icon: FolderOpen,
    scope: "workspace",
  },
  {
    id: "compute",
    labelKey: "settings.compute",
    titleKey: "settings.computePage.title",
    icon: ServerCog,
    scope: "workspace",
  },
];

/** Settings page content: vertical navigation on the left, active tab on the
 *  right. `scope` is the workspace cwd snapshot taken when the dialog opened
 *  (`null` = global settings); it must never read the live route context. */
export function SettingsContent({
  scope,
  onClose,
}: {
  scope: string | null;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const tab = useUiStore((state) => state.settingsSection);
  const changeTab = useUiStore((state) => state.setSettingsSection);
  const isNarrow = useMediaQuery("(max-width: 767px)", false);
  const mobileMenuOpen = useUiStore((state) => state.settingsMobileMenuOpen);
  const setMobileMenuOpen = useUiStore((state) => state.setSettingsMobileMenuOpen);
  const { apiKeyInput, setApiKeyInput, showKey, setShowKey } = useSettingsDraft();
  const [config, setConfig] = useState<SettingsConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const needsModelConfig = tab === "agent";
  const requestId = useRef(0);
  useEffect(
    () => () => {
      requestId.current++;
    },
    [scope],
  );
  const activeTab = TABS.find((item) => item.id === tab) ?? TABS[0];
  const effectiveScope = scope
    ? activeTab.scope
    : activeTab.scope === "workspace"
      ? "serverDirectory"
      : activeTab.scope === "mixed"
        ? "global"
        : activeTab.scope;
  const { icon: scopeIcon, label: scopeLabel } = SCOPES[effectiveScope];

  useEffect(() => {
    if (/\/settings\/?$/.test(window.location.pathname)) {
      const url = new URL(window.location.href);
      url.searchParams.set("section", tab);
      window.history.replaceState(window.history.state, "", url);
    }
    // jsdom does not implement scrollTo; guard for tests and old browsers.
    scrollRef.current?.scrollTo?.({ top: 0 });
  }, [tab]);

  const focusTab = (id: Tab) => {
    requestAnimationFrame(() => document.getElementById(`settings-tab-${id}`)?.focus());
  };

  const selectTab = (id: Tab) => {
    changeTab(id);
    if (isNarrow) {
      requestAnimationFrame(() => scrollRef.current?.focus({ preventScroll: true }));
    }
  };

  const handleNavKeyDown = (event: React.KeyboardEvent) => {
    const focusedId = (event.target as HTMLElement).id || `settings-tab-${tab}`;
    const index = TABS.findIndex((item) => `settings-tab-${item.id}` === focusedId);
    let next: Tab | null = null;
    if (event.key === "ArrowDown") next = TABS[(index + 1) % TABS.length].id;
    else if (event.key === "ArrowUp") next = TABS[(index - 1 + TABS.length) % TABS.length].id;
    else if (event.key === "Home") next = TABS[0].id;
    else if (event.key === "End") next = TABS[TABS.length - 1].id;
    if (next) {
      event.preventDefault();
      if (!isNarrow) changeTab(next);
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

  const navigation = (
    <nav
      role="tablist"
      aria-orientation="vertical"
      aria-label={t("nav.settings")}
      onKeyDown={handleNavKeyDown}
    >
      {TABS.map((item) => {
        const group = GROUP_STARTS[item.id];
        const selected = tab === item.id;
        return (
          <div key={item.id} className={cn(group && "settings-nav-group")}>
            {group && (
              <p role="presentation" className="settings-nav-label">
                {t(group)}
              </p>
            )}
            <button
              type="button"
              role="tab"
              id={`settings-tab-${item.id}`}
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              aria-controls="settings-tabpanel"
              onClick={() => selectTab(item.id)}
              className="settings-nav-tab"
            >
              <Icon icon={item.icon} size={16} className="shrink-0" />
              <span className="min-w-0 flex-1 text-left">{t(item.labelKey)}</span>
              <ChevronRight size={16} className="shrink-0 text-muted md:hidden" />
            </button>
          </div>
        );
      })}
    </nav>
  );

  return (
    <SettingsFrame
      title={t(activeTab.titleKey)}
      scope={
        <>
          <Icon icon={scopeIcon} size={13} className="shrink-0" />
          {t(scopeLabel)}
        </>
      }
      navigation={navigation}
      isNarrow={isNarrow}
      mobileMenuOpen={mobileMenuOpen}
      onBack={() => {
        setMobileMenuOpen(true);
        focusTab(tab);
      }}
      onClose={onClose}
      activeTabId={`settings-tab-${tab}`}
      scrollRef={scrollRef}
    >
      <Suspense fallback={<SettingsLoading />}>
        {/* Network and Web Search own tab-local edits. Leaving either tab
            discards unsubmitted form values; queued autosaves still flush. */}
        {tab === "web-search" && <WebSearchTab />}
        {tab === "network" && <NetworkTab />}
        {tab === "host-grants" &&
          (scope ? (
            <HostGrantsTab key={scope} cwd={scope} />
          ) : (
            <p role="status">{t("settings.hostGrants.chooseWorkspace")}</p>
          ))}
        {tab === "general" && <GeneralTab />}
        {tab === "models" && (
          <AIModelsTab
            scope={scope}
            apiKeyInput={apiKeyInput}
            setApiKeyInput={setApiKeyInput}
            showKey={showKey}
            setShowKey={setShowKey}
            saving={saving}
            saveKey={saveKey}
            deleteKey={deleteKey}
          />
        )}
        {tab === "agent" && (
          <AgentTab
            config={config}
            saving={saving === "compaction"}
            onSave={saveCompaction}
            scope={scope}
            loading={loading}
            error={error}
            onRefreshContext={loadConfig}
            onOpenModels={() => {
              selectTab("models");
              if (!isNarrow) focusTab("models");
            }}
          />
        )}
        {tab === "memory" && <MemoryTab />}
        {tab === "progress" && <ProgressTab />}
        {tab === "compute" && <ComputeSettings workspaceCwd={scope} />}
      </Suspense>
    </SettingsFrame>
  );
}
