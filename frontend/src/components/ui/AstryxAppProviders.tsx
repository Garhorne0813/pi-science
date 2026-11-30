import { useEffect, useState, type ReactNode } from "react";
import { InternationalizationProvider, type MessagesByLocale } from "@astryxdesign/core/i18n";
import { LayerProvider } from "@astryxdesign/core/Layer";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { resolveEffectiveLocale } from "../../i18n/config";
import { resolveSystemTheme, useUiStore } from "../../lib/ui";

type RuntimeMessages = Record<string, string>;

let cachedZhCatalog: RuntimeMessages | null = null;
let pendingZhCatalog: Promise<RuntimeMessages> | null = null;

function loadZhCatalog(): Promise<RuntimeMessages> {
  if (cachedZhCatalog) return Promise.resolve(cachedZhCatalog);
  if (!pendingZhCatalog) {
    pendingZhCatalog = import("@astryxdesign/core/locales/zh-CN.generated.js").then((mod) => {
      cachedZhCatalog = mod.default;
      return mod.default;
    });
  }
  return pendingZhCatalog;
}

function useResolvedMode(): "light" | "dark" {
  const theme = useUiStore((state) => state.theme);
  const [systemMode, setSystemMode] = useState<"light" | "dark">(() => resolveSystemTheme());

  useEffect(() => {
    if (theme !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemMode(media.matches ? "dark" : "light");
    const onChange = () => setSystemMode(media.matches ? "dark" : "light");
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, [theme]);

  return theme === "system" ? systemMode : theme;
}

function useResolvedLocale(): string {
  const locale = useUiStore((state) => state.locale);
  const [effective, setEffective] = useState(() => resolveEffectiveLocale(locale));

  useEffect(() => {
    setEffective(resolveEffectiveLocale(locale));
    if (locale !== "system" || typeof window === "undefined") return;
    const onChange = () => setEffective(resolveEffectiveLocale("system"));
    window.addEventListener("languagechange", onChange);
    return () => window.removeEventListener("languagechange", onChange);
  }, [locale]);

  return effective;
}

/**
 * Bridges Pi-Science's i18next locale choice to Astryx's
 * InternationalizationProvider, dynamically importing non-English catalogs on demand.
 */
export function AstryxLocaleBridge({ children }: { children: ReactNode }) {
  const effectiveLocale = useResolvedLocale();
  const isZh = effectiveLocale === "zh-Hans";
  const [zhCatalog, setZhCatalog] = useState<RuntimeMessages | null>(() => cachedZhCatalog);

  useEffect(() => {
    if (!isZh || zhCatalog) return;
    let cancelled = false;
    void loadZhCatalog().then((catalog) => {
      if (!cancelled) setZhCatalog(catalog);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isZh, zhCatalog]);

  const astryxLocale = isZh ? "zh-CN" : "en";
  const messages: MessagesByLocale | undefined = isZh && zhCatalog
    ? { "zh-CN": zhCatalog as unknown as MessagesByLocale[string] }
    : undefined;

  return (
    <InternationalizationProvider locale={astryxLocale} messages={messages}>
      {children}
    </InternationalizationProvider>
  );
}

/**
 * Root Astryx providers wrapping Theme (with concrete light/dark mode sync),
 * dynamic-import InternationalizationProvider, and LayerProvider.
 */
export function AstryxAppProviders({ children }: { children: ReactNode }) {
  const mode = useResolvedMode();

  return (
    <Theme theme={neutralTheme} mode={mode}>
      <AstryxLocaleBridge>
        <LayerProvider toast={{ position: "topEnd", maxVisible: 4 }}>
          {children}
        </LayerProvider>
      </AstryxLocaleBridge>
    </Theme>
  );
}
