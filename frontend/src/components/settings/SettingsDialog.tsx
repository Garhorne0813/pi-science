import { lazy, Suspense, useEffect } from "react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { Dialog } from "../ui/Dialog";
import { IconButton } from "../ui/Icon";
import { loadSettingsContent } from "./settings-loading";
import { SettingsDraftProvider } from "./settings-draft";

/** The settings content (vertical nav + tabs) is the heavy part; it only
 *  loads once the dialog is first opened. */
const SettingsContent = lazy(() => loadSettingsContent().then((m) => ({ default: m.SettingsContent })));

/** Floating settings dialog: one instance mounted at the layout root,
 *  driven entirely by the UI store, floating above every page.
 *
 *  A single Dialog host covers both breakpoints: narrow screens pin it to the
 *  bottom edge as a sheet, desktop centers it. The host is never swapped, so
 *  everything inside keeps its state on resize instead of remounting. */
export function SettingsDialog() {
  const { t } = useTranslation();
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const settingsSection = useUiStore((s) => s.settingsSection);
  const settingsScope = useUiStore((s) => s.settingsScope);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const pendingInteraction = useRuntimeStore((s) => s.pendingInteraction);
  const isNarrow = useMediaQuery("(max-width: 767px)", false);

  // The conversation blocks on agent interaction requests until the user responds;
  // never leave that request hidden behind the modal.
  useEffect(() => {
    if (settingsOpen && pendingInteraction) closeSettings();
  }, [settingsOpen, pendingInteraction, closeSettings]);

  const handleOpenChange = (open: boolean) => {
    if (!open) closeSettings();
  };

  const fallback = (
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
  );

  const body = settingsOpen ? (
    <Suspense fallback={fallback}>
      <SettingsContent scope={settingsScope} onClose={closeSettings} section={settingsSection} />
    </Suspense>
  ) : null;
  // The section is navigation, not identity: an external jump while the dialog is
  // open keeps this provider (and any in-progress draft) and only moves the active tab.
  const draftKey = `${settingsScope === null ? "global" : `workspace:${settingsScope}`}:${settingsOpen ? "open" : "closed"}`;

  return (
    <SettingsDraftProvider key={draftKey} initialTab={settingsSection}>
      <Dialog
        isOpen={settingsOpen}
        onOpenChange={handleOpenChange}
        aria-label={t("nav.settings")}
        width={isNarrow ? "100vw" : "min(1040px, calc(100vw - 40px))"}
        maxHeight={isNarrow ? "100dvh" : "min(88vh, 880px)"}
        position={isNarrow ? { bottom: 0, start: 0, end: 0 } : undefined}
        style={isNarrow ? { height: "100dvh", maxWidth: "100vw" } : undefined}
        padding={0}
        purpose="info"
        className="ui-dialog overflow-hidden"
      >
        <div
          className={
            isNarrow
              ? "flex h-[100dvh] min-h-0 w-full flex-col overflow-hidden"
              : "flex h-[min(88vh,880px)] min-h-0 w-full flex-col overflow-hidden"
          }
        >
          {body}
        </div>
      </Dialog>
    </SettingsDraftProvider>
  );
}
