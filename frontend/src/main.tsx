import { StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import "./index.css";
import i18n, { i18nReady } from "./i18n";
import { router } from "./app/router";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useUiStore, applyTheme } from "./lib/ui";
import { queryClient } from "./lib/client/query-client";
import { FeedbackProvider } from "./components/feedback/FeedbackProvider";
import { AstryxAppProviders } from "./components/ui/AstryxAppProviders";
import { resolveEffectiveLocale } from "./i18n/config";
import { useTranslation } from "react-i18next";

const initialUi = useUiStore.getState();
applyTheme(initialUi.theme);
document.documentElement.lang = resolveEffectiveLocale(initialUi.locale);

// Translation resources load in a separate chunk. Mount immediately so a slow
// or failed locale request never leaves the webview as an unexplained blank page.
void i18nReady.catch(() => undefined);

/** The fallback renders before the locale chunk settles, so it must not suspend
 *  on the namespace; it re-renders once the resources finish loading. */
function AppLoading() {
  const { t } = useTranslation(undefined, { useSuspense: false });
  return (
    <div role="status" className="p-8 text-muted">
      {t("app.loading", { defaultValue: "Loading Pi-Science…" })}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary
      fallback={
        <div className="p-8 text-center">
          <h2 className="text-error-text">{i18n.t("errors.applicationTitle")}</h2>
          <p className="text-muted">{i18n.t("errors.applicationUnexpected")}</p>
          <button
            onClick={() => window.location.reload()}
            className="mt-4 cursor-pointer rounded-input border border-border px-4 py-2"
          >
            {i18n.t("errors.reloadApplication")}
          </button>
        </div>
      }
    >
      <Suspense fallback={<AppLoading />}>
        <AstryxAppProviders>
          <QueryClientProvider client={queryClient}>
            <FeedbackProvider>
              <RouterProvider router={router} />
            </FeedbackProvider>
          </QueryClientProvider>
        </AstryxAppProviders>
      </Suspense>
    </ErrorBoundary>
  </StrictMode>,
);
