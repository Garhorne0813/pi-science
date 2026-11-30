import { lazy, Suspense, useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { IconButton } from "../ui/Icon";
import { loadSettingsContent } from "./settings-loading";

/** The settings content (vertical nav + tabs) is the heavy part; it only
 *  loads once the dialog is first opened. */
const SettingsContent = lazy(() => loadSettingsContent().then((m) => ({ default: m.SettingsContent })));

/** Floating settings dialog: one instance mounted at the layout root,
 *  driven entirely by the UI store, floating above every page. */
export function SettingsDialog() {
  const { t } = useTranslation();
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const settingsSection=useUiStore(s=>s.settingsSection);
  const settingsScope = useUiStore((s) => s.settingsScope);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const pendingInteraction = useRuntimeStore((s) => s.pendingInteraction);
  const panelRef = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);

  // The conversation blocks on agent interaction requests until the user responds;
  // never leave that request hidden behind the modal.
  useEffect(() => {
    if (settingsOpen && pendingInteraction) closeSettings();
  }, [settingsOpen, pendingInteraction, closeSettings]);

  useEffect(() => {
    if (settingsOpen) {
      lastFocused.current = document.activeElement as HTMLElement | null;
      panelRef.current?.focus();
    } else if (lastFocused.current) {
      lastFocused.current.focus();
      lastFocused.current = null;
    }
  }, [settingsOpen]);

  // Keep Tab inside the modal so keyboard users cannot reach the background;
  // Escape lives on the overlay so it still closes when focus escaped once.
  const handlePanelKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const candidates = panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])',
    );
    const narrow = window.matchMedia?.("(max-width: 767px)").matches ?? false;
    const focusables = candidates ? Array.from(candidates).filter((element) => narrow || element.dataset.settingsMobileOnly !== "true") : [];
    if (!focusables || focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    // The panel itself is the initial focus target, so Shift+Tab right after
    // opening must wrap to the last control instead of escaping the modal.
    const atEdge = (element: Element | null) => element === first || element === panelRef.current;
    if (event.shiftKey && atEdge(document.activeElement)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  if (!settingsOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/40 p-0 backdrop-blur-[4px] sm:p-2 md:p-5"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) closeSettings(); }}
      onKeyDown={(event) => { if (event.key === "Escape") closeSettings(); }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("nav.settings")}
        tabIndex={-1}
        onKeyDown={handlePanelKeyDown}
        className={cn(
          "ui-dialog flex h-full w-full overflow-hidden outline-none",
          "rounded-none border-0 shadow-none md:h-[min(88vh,880px)] md:w-[min(1040px,calc(100vw-40px))] md:rounded-large md:border md:shadow-pop md:ring-1 md:ring-inset md:ring-white/30 dark:md:ring-white/5",
        )}
      >
        <Suspense fallback={(
          <div className="flex min-h-0 min-w-0 flex-1">
            <div className="flex w-14 shrink-0 flex-col border-r border-faint bg-sidebar px-2.5 pt-panel pb-panel md:w-[248px] md:px-3.5 md:pt-5 md:pb-3" />
            <div className="settings-page settings-scroll settings-studio-canvas min-w-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex min-h-full w-full max-w-[760px] flex-col md:px-8">
                <header className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-card border-b border-faint bg-surface/90 px-card py-panel backdrop-blur-md md:px-0 md:py-5">
                  <h1 className="text-ui-title font-semibold tracking-[-0.025em] text-text">{t("nav.settings")}</h1>
                  <IconButton
                    icon={X}
                    label={t("common.close")}
                    size="standard"
                    className="h-8 w-8 rounded-full border border-border/60 bg-surface-raised hover:bg-surface-hover"
                    onClick={closeSettings}
                  />
                </header>
                <div className="flex min-h-0 flex-1 items-center justify-center px-card py-card text-sm text-muted md:px-6 md:py-6">
                  {t("common.loading")}
                </div>
              </div>
            </div>
          </div>
        )}>
          <SettingsContent key={`${settingsScope === null ? "global" : `workspace:${settingsScope}`}:${settingsSection}`} initialTab={settingsSection} scope={settingsScope} onClose={closeSettings} />
        </Suspense>
      </div>
    </div>
  );
}
