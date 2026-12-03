import { useEffect, useState, type ReactNode } from "react";
import { InternationalizationProvider, type MessagesByLocale } from "@astryxdesign/core/i18n";
import { LayerProvider } from "@astryxdesign/core/Layer";
import { Theme } from "@astryxdesign/core/theme";
import zhCatalogMessages from "@astryxdesign/core/locales/zh-CN.generated.js";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { resolveEffectiveLocale } from "../../i18n/config";
import { resolveSystemTheme, useUiStore } from "../../lib/ui";

/** The zh-CN catalog ships in the bundle (about 5.3 kB gzip). Static import
 *  keeps the provider synchronous: no load state, no retry machine, and the
 *  first Chinese render already has its strings. */
const zhCatalog = zhCatalogMessages as unknown as Record<string, string>;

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
 * InternationalizationProvider. Both catalogs are bundled, so switching the
 * locale only swaps the messages object.
 */
export function AstryxLocaleBridge({ children }: { children: ReactNode }) {
  const effectiveLocale = useResolvedLocale();
  const isZh = effectiveLocale === "zh-Hans";
  const messages: MessagesByLocale | undefined = isZh
    ? { "zh-CN": zhCatalog as unknown as MessagesByLocale[string] }
    : undefined;

  return (
    <InternationalizationProvider locale={isZh ? "zh-CN" : "en"} messages={messages}>
      {children}
    </InternationalizationProvider>
  );
}

/**
 * Root Astryx providers wrapping Theme (with concrete light/dark mode sync),
 * InternationalizationProvider, and LayerProvider.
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
