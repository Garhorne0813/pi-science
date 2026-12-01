import { useEffect, useRef, useState, type ReactNode } from "react";
import { InternationalizationProvider, type MessagesByLocale } from "@astryxdesign/core/i18n";
import { LayerProvider } from "@astryxdesign/core/Layer";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";
import { resolveEffectiveLocale } from "../../i18n/config";
import { resolveSystemTheme, useUiStore } from "../../lib/ui";

type RuntimeMessages = Record<string, string>;

export const ZH_CATALOG_MAX_ATTEMPTS = 3;

export interface ZhCatalogLoader {
  load: () => Promise<RuntimeMessages>;
  getCached: () => RuntimeMessages | null;
}

/**
 * Owns the zh-CN catalog cache. A failed import clears the pending promise so a
 * later call (or the bounded retry in the bridge) can try again instead of
 * awaiting the same rejected promise forever.
 */
export function createZhCatalogLoader(load: () => Promise<RuntimeMessages>): ZhCatalogLoader {
  let cached: RuntimeMessages | null = null;
  let pending: Promise<RuntimeMessages> | null = null;
  return {
    load: () => {
      if (cached) return Promise.resolve(cached);
      if (!pending) {
        pending = load()
          .then((catalog) => {
            cached = catalog;
            return catalog;
          })
          .catch((error: unknown) => {
            pending = null;
            throw error;
          });
      }
      return pending;
    },
    getCached: () => cached,
  };
}

function importZhCatalog(): Promise<RuntimeMessages> {
  return import("@astryxdesign/core/locales/zh-CN.generated.js").then((mod) => mod.default);
}

const defaultZhCatalogLoader = createZhCatalogLoader(importZhCatalog);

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

function reportCatalogError(error: unknown) {
  console.error("[i18n] failed to load the Astryx zh-CN catalog", error);
}

/**
 * Bridges Pi-Science's i18next locale choice to Astryx's
 * InternationalizationProvider, dynamically importing non-English catalogs on demand.
 */
export function AstryxLocaleBridge({
  children,
  loadCatalog = defaultZhCatalogLoader.load,
  onCatalogError,
}: {
  children: ReactNode;
  /** Visible for tests; defaults to the shared cache-backed loader. */
  loadCatalog?: () => Promise<RuntimeMessages>;
  onCatalogError?: (error: unknown) => void;
}) {
  const effectiveLocale = useResolvedLocale();
  const isZh = effectiveLocale === "zh-Hans";
  const [zhCatalog, setZhCatalog] = useState<RuntimeMessages | null>(() => defaultZhCatalogLoader.getCached());
  const [failedAttempts, setFailedAttempts] = useState(0);
  const onCatalogErrorRef = useRef(onCatalogError);
  onCatalogErrorRef.current = onCatalogError;

  useEffect(() => {
    if (!isZh || zhCatalog || failedAttempts >= ZH_CATALOG_MAX_ATTEMPTS) return;
    let cancelled = false;
    void loadCatalog().then((catalog) => {
      if (!cancelled) setZhCatalog(catalog);
    }).catch((error: unknown) => {
      if (cancelled) return;
      (onCatalogErrorRef.current ?? reportCatalogError)(error);
      setFailedAttempts((attempts) => attempts + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [failedAttempts, isZh, loadCatalog, zhCatalog]);

  useEffect(() => {
    if (!isZh) setFailedAttempts(0);
  }, [isZh]);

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
