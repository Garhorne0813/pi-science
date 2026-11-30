import { useEffect, useRef, useState } from "react";
import { ChevronDown, Maximize2, Minimize2, X } from "lucide-react";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { useTranslation } from "react-i18next";
import type { Inspector } from "../../types/thread";
import { useUiStore, type InspectorTab } from "@/lib/ui";
import { cn } from "@/lib/ui";
import { notifyInspectorLayoutChange } from "@/lib/ui/inspector-layout";
import { IconButton } from "../ui/Icon";
import { ErrorBoundary } from "../ErrorBoundary";
import { InspectorShell } from "./InspectorShell";
import { previewFocusables, inertPreviewBackground, focusPreviewElement } from "./preview-focus";
import { bindPreviewFrameEscape } from "./iframe-focus";
import { PreviewPaneControls } from "./PreviewPaneControls";

function tabTitle(data: Inspector, sessionKernelTitle: string): string {
  switch (data.variant) {
    case "file": return data.sha256 ? `${data.filename} (${data.version ? `v${data.version}` : data.sha256.slice(0, 8)})` : data.filename;
    case "notebook-file": return data.path.split(/[\\/]/).pop() || data.path;
    case "pdf": return data.filename || data.path?.split(/[\\/]/).pop() || "PDF";
    case "artifact": return data.filename || data.title;
    case "notebook": return data.notebookId;
    case "notebook-panel": return sessionKernelTitle;
  }
}

export function InspectorTabs({
  tabs,
  activeTabId,
  cwd,
  sessionId,
  reserveControls = false,
  showFileTreeToggle = false,
}: {
  tabs: InspectorTab[];
  activeTabId: string;
  cwd?: string;
  sessionId?: string;
  /** Keep the fixed preview layout controls from covering the scroll viewport. */
  reserveControls?: boolean;
  showFileTreeToggle?: boolean;
}) {
  const { t } = useTranslation();
  const activateTab = useUiStore((state) => state.activateInspectorTab);
  const closeTab = useUiStore((state) => state.closeInspectorTab);
  const [expandedTabId, setExpandedTabId] = useState<string | null>(null);
  // Keep visited tabs mounted so drafts and per-file view state survive tab
  // switches, but do not parse/load every unopened preview on first render.
  const [mountedTabIds, setMountedTabIds] = useState<Set<string>>(
    () => (activeTabId ? new Set([activeTabId]) : new Set()),
  );
  const expandedPanelRef = useRef<HTMLDivElement | null>(null);
  const tabScrollRef = useRef<HTMLDivElement | null>(null);
  // Focus origin of the expanded dialog, restored when it closes.
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const reverseTabRef = useRef(false);

  useEffect(() => {
    const validIds = new Set(tabs.map((tab) => tab.id));
    setMountedTabIds((current) => {
      const next = new Set([...current].filter((id) => validIds.has(id)));
      if (activeTabId) next.add(activeTabId);
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [activeTabId, tabs]);

  useEffect(() => {
    if (!expandedTabId) return;
    if (expandedTabId !== activeTabId || !tabs.some((tab) => tab.id === expandedTabId)) {
      setExpandedTabId(null);
    }
  }, [activeTabId, expandedTabId, tabs]);

  useEffect(() => {
    notifyInspectorLayoutChange();
    if (!expandedTabId) return;
    // Remember where focus came from and move it into the expanded dialog.
    lastFocusedRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restoreBackground = expandedPanelRef.current ? inertPreviewBackground(expandedPanelRef.current) : undefined;
    expandedPanelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") reverseTabRef.current = event.shiftKey;
      const nestedDialog = event.target instanceof HTMLElement ? event.target.closest('[role="dialog"]') : null;
      if (nestedDialog && nestedDialog !== expandedPanelRef.current) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        setExpandedTabId(null);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const panel = expandedPanelRef.current;
      if (!panel || !(event.target instanceof Node) || panel.contains(event.target)) return;
      // iframe key events do not bubble to React. Contain native focus when
      // Tab leaves a browsing context, including a browser-owned PDF viewer.
      const available = previewFocusables(panel);
      ((reverseTabRef.current ? available.at(-1) : available[0]) ?? panel).focus();
    };
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown);
    const unbindFrames = expandedPanelRef.current ? bindPreviewFrameEscape(expandedPanelRef.current, () => setExpandedTabId(null), (reverse) => { reverseTabRef.current = reverse; }) : undefined;
    return () => {
      unbindFrames?.();
      document.removeEventListener("focusin", onFocusIn);
      restoreBackground?.();
      window.removeEventListener("keydown", onKeyDown);
      lastFocusedRef.current?.focus();
      lastFocusedRef.current = null;
    };
  }, [expandedTabId]);

  useEffect(() => {
    const root = tabScrollRef.current;
    const scroller = root?.matches('[role="tablist"]') ? root : root?.querySelector<HTMLElement>('[role="tablist"]');
    if (!scroller) return;
    const handleWheel = (event: WheelEvent) => {
      if (scroller.scrollWidth <= scroller.clientWidth) return;
      // Preserve native horizontal trackpad gestures. A regular vertical
      // mouse wheel over the tab strip moves the tabs horizontally instead.
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const previousScrollLeft = scroller.scrollLeft;
      scroller.scrollLeft += event.deltaY;
      if (scroller.scrollLeft !== previousScrollLeft) event.preventDefault();
    };
    scroller.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      scroller.removeEventListener("wheel", handleWheel);
    };
  }, []);

  // Keep Tab inside the expanded dialog so keyboard users cannot reach the
  // background while it is open.
  const handleExpandedPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !expandedPanelRef.current) return;
    const nestedDialog = (event.target as HTMLElement).closest?.('[role="dialog"]');
    if (nestedDialog && nestedDialog !== expandedPanelRef.current) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setExpandedTabId(null);
      return;
    }
    if (event.key !== "Tab") return;
    const available = previewFocusables(expandedPanelRef.current);
    if (available.length === 0) { event.preventDefault(); return; }
    const first = available[0];
    const last = available[available.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === expandedPanelRef.current)) {
      event.preventDefault();
      focusPreviewElement(last, true);
    } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === expandedPanelRef.current)) {
      event.preventDefault();
      focusPreviewElement(first);
    } else {
      const index = available.indexOf(document.activeElement as HTMLElement);
      const destination = available[index + (event.shiftKey ? -1 : 1)];
      if (destination?.tagName === "IFRAME") {
        event.preventDefault();
        focusPreviewElement(destination, event.shiftKey);
      }
    }
  };

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const activeTitle = activeTab ? tabTitle(activeTab.data, t("notebook.sessionKernel")) : "";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative flex h-11 shrink-0 items-center border-b border-border bg-surface">
        <div
          ref={tabScrollRef}
          className={cn(
            "flex h-11 min-w-0 flex-1 items-center gap-0.5 border-b border-border pr-1",
            // Reserve a real layout column for the floating layout controls.
            reserveControls && (showFileTreeToggle ? "mr-28" : "mr-20"),
          )}
        >
          <TabList
            role="tablist"
            aria-label={t("filePreview.openFiles")}
            value={activeTabId}
            onChange={activateTab}
            overflow="scroll"
            size="md"
            className="h-11 min-w-0 flex-1 px-1"
          >
            {tabs.map((tab, index) => {
              const title = tabTitle(tab.data, t("notebook.sessionKernel"));
              return (
                <Tab
                  key={tab.id}
                  value={tab.id}
                  label={title}
                  panelId={`inspector-panel-${index}`}
                  onAuxClick={(event) => {
                    if (event.button === 1) closeTab(tab.id);
                  }}
                  className="max-w-48 text-ui-label"
                />
              );
            })}
          </TabList>
          {tabs.length > 1 && (
            <DropdownMenu
              placement="below"
              alignment="end"
              menuWidth={220}
              className="ui-popover z-[110]"
              aria-label={t("filePreview.openFiles")}
              renderTrigger={(triggerProps) => (
                <button
                  {...triggerProps}
                  type="button"
                  aria-label={t("filePreview.switchTab")}
                  className="flex h-icon w-icon shrink-0 items-center justify-center rounded-input text-muted hover:bg-surface-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <ChevronDown size={14} />
                </button>
              )}
            >
              {tabs.map((tab) => {
                const title = tabTitle(tab.data, t("notebook.sessionKernel"));
                return (
                  <DropdownMenuItem
                    key={tab.id}
                    label={title}
                    onClick={() => activateTab(tab.id)}
                  />
                );
              })}
            </DropdownMenu>
          )}
          {activeTab && (
            <IconButton
              icon={X}
              label={t("filePreview.closeTab", { filename: activeTitle })}
              size="compact"
              className="h-9 w-9 shrink-0 text-muted hover:bg-surface-hover hover:text-text"
              onClick={() => closeTab(activeTab.id)}
            />
          )}
        </div>
        {reserveControls && <PreviewPaneControls embedded showFileTreeToggle={showFileTreeToggle} />}
      </div>

      <div className="min-h-0 flex-1">
        {expandedTabId && (
          <div
            aria-hidden="true"
            className="fixed inset-0 z-40 bg-black/50"
            onClick={() => setExpandedTabId(null)}
          />
        )}
        {tabs.map((tab, index) => {
          const active = tab.id === activeTabId;
          const expanded = tab.id === expandedTabId;
          const title = tabTitle(tab.data, t("notebook.sessionKernel"));
          const mounted = active || mountedTabIds.has(tab.id);
          return (
            <div
              ref={expanded ? expandedPanelRef : undefined}
              key={tab.id}
              id={`inspector-panel-${index}`}
              role={expanded ? "dialog" : "tabpanel"}
              aria-modal={expanded || undefined}
              aria-label={expanded ? title : undefined}
              tabIndex={expanded ? -1 : undefined}
              hidden={!active}
              style={expanded ? { width: "92vw", height: "92vh", left: "4vw", top: "4vh" } : undefined}
              onKeyDown={expanded ? handleExpandedPanelKeyDown : undefined}
              className={cn(
                "h-full",
                expanded && "preview-focus fixed z-50 overflow-hidden rounded-xl border border-border bg-surface shadow-2xl",
              )}
            >
              {mounted && (
                <ErrorBoundary>
                  <InspectorShell
                    inspector={tab.data}
                    onClose={() => closeTab(tab.id)}
                    cwd={cwd}
                    sessionId={sessionId}
                    focused={expanded}
                    compactHeader
                    controls={["file", "pdf", "artifact", "notebook-file"].includes(tab.data.variant) ? (
                      <IconButton
                        icon={expanded ? Minimize2 : Maximize2}
                        label={t(expanded ? "filePreview.exitFocus" : "filePreview.focus")}
                        size="compact"
                        className="hidden text-text lg:inline-flex"
                        aria-pressed={expanded}
                        onClick={() => {
                          setExpandedTabId(expanded ? null : tab.id);
                          notifyInspectorLayoutChange();
                        }}
                      />
                    ) : undefined}
                  />
                </ErrorBoundary>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
