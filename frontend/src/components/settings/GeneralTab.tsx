import { SettingsSaveMode } from "./SettingsSaveMode";
import { useSyncExternalStore } from "react";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { shippedLocales } from "../../i18n/config";
import { cn, resolveSystemTheme, useUiStore } from "../../lib/ui";
import { SettingsSelectMenu } from "./SettingsSelectMenu";

const THEMES = [{ value: "system", icon: Monitor }, { value: "light", icon: Sun }, { value: "dark", icon: Moon }] as const;

function subscribeSystemTheme(onChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }
  media.addListener(onChange);
  return () => media.removeListener(onChange);
}

function ThemePreviewThumb({ mode, resolvedSystem }: { mode: "system" | "light" | "dark"; resolvedSystem: string }) {
  if (mode === "system") {
    return (
      <div aria-hidden="true" data-theme={resolvedSystem} className="relative flex h-[76px] overflow-hidden rounded-small border border-border">
        {/* Left half: crisp light workbench */}
        <div data-theme="light" className="flex w-1/2 overflow-hidden bg-bg">
          <div className="flex w-6 shrink-0 flex-col gap-1.5 border-r border-faint bg-sidebar p-1.5">
            <div className="h-2.5 w-2.5 rounded-[4px] bg-accent" />
            <div className="h-1 w-3 rounded-full bg-muted/35" />
            <div className="h-1 w-2.5 rounded-full bg-muted/25" />
          </div>
          <div className="flex flex-1 flex-col justify-between p-2">
            <div className="space-y-1">
              <div className="ml-auto h-2 w-10 rounded-full bg-accent-soft" />
              <div className="h-1 w-12 rounded-full bg-text/20" />
              <div className="h-1 w-9 rounded-full bg-text/15" />
            </div>
            <div className="h-2.5 w-full rounded-full border border-border bg-surface" />
          </div>
        </div>
        {/* Right half: obsidian dark workbench */}
        <div data-theme="dark" className="flex w-1/2 overflow-hidden border-l border-border/60 bg-bg">
          <div className="flex flex-1 flex-col justify-between p-2">
            <div className="space-y-1">
              <div className="ml-auto h-2 w-10 rounded-full bg-accent-soft" />
              <div className="h-1 w-12 rounded-full bg-text/25" />
              <div className="h-1 w-8 rounded-full bg-text/15" />
            </div>
            <div className="flex items-center justify-end rounded-full border border-border bg-surface-raised px-1 py-0.5">
              <div className="h-1.5 w-1.5 rounded-full bg-accent" />
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div aria-hidden="true" data-theme={mode} className="flex h-[76px] overflow-hidden rounded-small border border-border bg-bg">
      <div className="flex w-11 shrink-0 flex-col gap-1.5 border-r border-faint bg-sidebar p-2">
        <div className="flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-[4px] bg-accent" />
          <span className="h-1 w-4 rounded-full bg-text/30" />
        </div>
        <div className="mt-1 h-2 w-full rounded-[3px] bg-surface-raised shadow-sm ring-1 ring-border/60" />
        <div className="h-1 w-5 rounded-full bg-muted/30" />
        <div className="h-1 w-6 rounded-full bg-muted/20" />
      </div>
      <div className="flex flex-1 flex-col justify-between p-2.5">
        <div className="space-y-1.5">
          <div className="ml-auto h-2.5 w-14 rounded-full bg-accent-soft" />
          <div className="h-1.5 w-3/4 rounded-full bg-text/20" />
          <div className="h-1.5 w-1/2 rounded-full bg-text/15" />
        </div>
        <div className="flex h-3.5 items-center justify-end rounded-full border border-border bg-surface-raised px-1">
          <span className="h-2 w-2 rounded-full bg-accent" />
        </div>
      </div>
    </div>
  );
}

export function GeneralTab() {
  const { t } = useTranslation();
  const systemTheme = useSyncExternalStore(subscribeSystemTheme, resolveSystemTheme, () => "light");
  const theme = useUiStore((state) => state.theme);
  const setTheme = useUiStore((state) => state.setTheme);
  const locale = useUiStore((state) => state.locale);
  const setLocale = useUiStore((state) => state.setLocale);
  const previewPaneSide = useUiStore((state) => state.previewPaneSide);
  const setPreviewPaneSide = useUiStore((state) => state.setPreviewPaneSide);
  const previewFileTreeSide = useUiStore((state) => state.previewFileTreeSide);
  const setPreviewFileTreeSide = useUiStore((state) => state.setPreviewFileTreeSide);
  return (
    <div className="space-y-5">
      <section aria-labelledby="settings-appearance-title" className="settings-studio-card rounded-card p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 id="settings-appearance-title" className="text-ui-body font-semibold tracking-[-0.015em] text-text">{t("settings.appearance.label")}</h3>

          </div>
          <SettingsSaveMode automatic />
        </div>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          {THEMES.map(({ value, icon: ThemeIcon }) => {
            const active = theme === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => setTheme(value)}
                className={cn(
                  "group rounded-card p-3 text-left outline-none transition-[background-color,box-shadow] duration-fast ease-standard focus-visible:ring-2 focus-visible:ring-accent",
                  active
                    ? "bg-accent-soft/35 ring-2 ring-accent"
                    : "bg-surface/85 hover:bg-surface-hover/75",
                )}
              >
                <ThemePreviewThumb mode={value} resolvedSystem={systemTheme} />
                <span className="mt-2.5 flex items-center justify-between gap-2 text-ui-label font-medium text-text">
                  <span className="flex items-center gap-1.5">
                    <ThemeIcon size={14} className={active ? "text-accent" : "text-muted"} />
                    {t(`settings.appearance.${value}`)}
                  </span>
                  {active && (
                    <span className="flex h-4 w-4 items-center justify-center rounded-full bg-accent text-accent-fg">
                      <Check size={10} strokeWidth={2.5} />
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      <section className="settings-studio-card divide-y divide-faint rounded-card px-5">
        <div className="flex flex-col gap-2.5 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="min-w-0 flex-1"><h3 className="text-ui-label font-medium text-text">{t("settings.language.label")}</h3></div>
          <SettingsSelectMenu ariaLabel={t("settings.language.label")} value={locale} options={[{ value: "system", label: t("settings.language.system") }, ...shippedLocales.map((entry) => ({ value: entry.code, label: entry.label }))]} className="max-w-full self-start sm:self-auto" onSelect={setLocale} />
        </div>
        <div className="flex flex-col gap-2.5 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="min-w-0 flex-1"><h3 className="text-ui-label font-medium text-text">{t("settings.layout.panelOrder.label")}</h3></div>
          <SettingsSelectMenu ariaLabel={t("settings.layout.panelOrder.label")} value={previewPaneSide} options={[{ value: "right", label: t("settings.layout.panelOrder.conversationPreview") }, { value: "left", label: t("settings.layout.panelOrder.previewConversation") }]} className="max-w-full self-start sm:self-auto" onSelect={(next) => setPreviewPaneSide(next as "left" | "right")} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 py-4">
          <div className="min-w-0 flex-1"><h3 className="text-ui-label text-text">{t("settings.layout.fileTreeSide.label")}</h3><p className="mt-1 text-ui-caption text-muted">{t("settings.redesign.fileTreeSideHelp")}</p></div>
          <SettingsSelectMenu ariaLabel={t("settings.layout.fileTreeSide.label")} value={previewFileTreeSide} options={[{ value: "left", label: t("settings.layout.fileTreeSide.left") }, { value: "right", label: t("settings.layout.fileTreeSide.right") }]} className="max-w-full" onSelect={(next) => setPreviewFileTreeSide(next as "left" | "right")} />
        </div>
      </section>
    </div>
  );
}
