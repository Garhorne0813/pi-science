import { useEffect, useId, useRef, useState } from "react";
import { File, Minimize2, Pin, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Inspector } from "../../types/thread";
import { useUiStore, type InspectorTab } from "@/lib/ui";
import { cn } from "@/lib/ui";
import { notifyInspectorLayoutChange } from "@/lib/ui/inspector-layout";
import { Icon, IconButton } from "../ui/Icon";
import { ErrorBoundary } from "../ErrorBoundary";
import { InspectorShell } from "./InspectorShell";
import { previewFocusables, inertPreviewBackground, focusPreviewElement } from "./preview-focus";
import { bindPreviewFrameEscape } from "./iframe-focus";
import { PreviewFileTreeToggle, PreviewPaneControls } from "./PreviewPaneControls";
import { PreviewLayoutMenu } from "./PreviewLayoutMenu";

import { InspectorTabContextMenu, OpenInspectorFiles } from "./InspectorTabMenus";

// Astryx renders dropdowns with a header as dialog popovers.
const openFileMenu = '[aria-expanded="true"]:is([aria-haspopup="menu"], [aria-haspopup="dialog"])';

function tabTitle(data: Inspector, sessionKernelTitle: string): string {
  switch (data.variant) {
    case "file": return data.sha256 ? `${data.filename} (${data.version ? `v${data.version}` : data.sha256.slice(0, 8)})` : data.filename;
    case "notebook-file": return data.path.split(/[\\/]/).pop() || data.path;
    case "pdf": return data.filename || data.path?.split(/[\\/]/).pop() || "PDF";
    case "artifact": return data.filename || data.title;
    case "notebook": return data.notebookId;
    case "workbench": return data.title;
    case "notebook-panel": return sessionKernelTitle;
  }
}

export function InspectorTabs({
  tabs,
  activeTabId,
  cwd,
  sessionId,
  visible = true,
  showFileTreeToggle = false,
}: {
  tabs: InspectorTab[];
  activeTabId: string;
  cwd?: string;
  sessionId?: string;
  visible?: boolean;
  showFileTreeToggle?: boolean;
}) {
  const { t } = useTranslation();
  const panelPrefix = useId();
  const entries = tabs.map((tab) => ({ ...tab, title: tabTitle(tab.data, t("notebook.sessionKernel")) }));
  const [contextTabId, setContextTabId] = useState<string | null>(null);
  const contextTab = visible ? entries.find((tab) => tab.id === contextTabId) : undefined;
  const contextAnchorRef = useRef<HTMLElement | null>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const activateTab = useUiStore((state) => state.activateInspectorTab);
  const closeTab = useUiStore((state) => state.closeInspectorTab);
  const [expandedTabId, setExpandedTabId] = useState<string | null>(null);
  // Keep visited tabs mounted so drafts and per-file view state survive tab
  // switches, but do not parse/load every unopened preview on first render.
  const [mountedTabIds, setMountedTabIds] = useState<Set<string>>(
    () => (activeTabId ? new Set([activeTabId]) : new Set()),
  );
  useEffect(()=>{
    if(!visible||tabs.find(tab=>tab.id===activeTabId)?.data.variant!=="workbench")return;
    function toggle(event:KeyboardEvent){
      if((event.metaKey||event.ctrlKey)&&event.shiftKey&&event.key.toLowerCase()==="w"){
        event.preventDefault();
        setExpandedTabId(id=>id?null:activeTabId)
      }
    }
    window.addEventListener("keydown",toggle);
    return ()=>window.removeEventListener("keydown",toggle)
  },[visible,tabs,activeTabId]);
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
    if (!visible || expandedTabId !== activeTabId || !tabs.some((tab) => tab.id === expandedTabId)) {
      setExpandedTabId(null);
    }
  }, [activeTabId, expandedTabId, tabs, visible]);

  useEffect(() => {
    notifyInspectorLayoutChange();
    if (!expandedTabId) return;
    // Remember where focus came from and move it into the expanded dialog.
    const restoreBackground = expandedPanelRef.current ? inertPreviewBackground(expandedPanelRef.current) : undefined;
    expandedPanelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") reverseTabRef.current = event.shiftKey;
      const panel = expandedPanelRef.current;
      // Escape from within the panel is handled during capture so a menu
      // can close without also dismissing focus mode during the same event.
      if (event.target instanceof Node && panel?.contains(event.target)) return;
      if (event.target instanceof Element && event.target.closest('dialog[open], [role="dialog"], [popover], [role="menu"]')) return;
      if (event.key === "Escape" && !event.defaultPrevented && !panel?.querySelector(openFileMenu)) {
        event.preventDefault();
        event.stopPropagation();
        setExpandedTabId(null);
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const panel = expandedPanelRef.current;
      if (!panel || !(event.target instanceof Element) || panel.contains(event.target)) return;
      if (event.target.closest("[popover], dialog[open], [role=menu]")) return;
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
    const scroller = tabScrollRef.current;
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

  useEffect(() => {
    const scroller = tabScrollRef.current;
    if (!scroller || !visible) return;
    const reveal = () => scroller.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.closest<HTMLElement>("[data-inspector-tab-item]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [activeTabId, tabs, visible]);

  const handleExpandedPanelEscape = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    const layer = target.closest?.('dialog[open], [role="dialog"], [popover], [role="menu"]');
    if (layer !== event.currentTarget) return;
    const openTrigger = event.currentTarget.querySelector<HTMLButtonElement>(openFileMenu);
    if (openTrigger && openTrigger !== target) return;
    event.preventDefault();
    event.stopPropagation();
    if (openTrigger) openTrigger.click();
    else setExpandedTabId(null);
  };

  // Keep Tab inside the expanded dialog so keyboard users cannot reach the
  // background while it is open.
  const handleExpandedPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || !expandedPanelRef.current) return;
    const nestedLayer = (event.target as HTMLElement).closest?.('dialog[open], [role="dialog"], [popover], [role="menu"]');
    if (nestedLayer && nestedLayer !== expandedPanelRef.current) return;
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

  const focusTabAt = (nextIndex: number) => {
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    activateTab(nextTab.id);
    window.requestAnimationFrame(() => {
      tabScrollRef.current?.querySelector<HTMLElement>(`[role="tab"][data-tab-index="${nextIndex}"]`)?.focus();
    });
  };

  const focusSibling = (currentId: string, direction: -1 | 1) => {
    const index = tabs.findIndex((tab) => tab.id === currentId);
    if (index === -1 || tabs.length === 0) return;
    focusTabAt((index + direction + tabs.length) % tabs.length);
  };

  const focusActiveTab = () => window.requestAnimationFrame(() => {
    if (useUiStore.getState().inspectorCloseRequest) return;
    const active = tabScrollRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    const fallback = document.querySelector<HTMLElement>("[data-preview-tree-toggle]") ?? document.getElementById("main-content");
    (active ?? fallback)?.focus({ preventScroll: true });
  });

  const requestTabClose = (id: string) => {
    closeTab(id);
    focusActiveTab();
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="preview-tab-bar flex shrink-0 items-center border-b border-border bg-surface px-1">
        {showFileTreeToggle && <PreviewFileTreeToggle />}
        <div ref={tabScrollRef} role="tablist" aria-label={t("filePreview.openFiles")}
          className="h-full min-w-0 flex-1 overflow-x-auto overflow-y-hidden [container-type:inline-size] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <div className="flex h-full w-max min-w-full items-stretch">
            {entries.map((tab, index) => {
              const active = tab.id === activeTabId;
              return (
                <div key={tab.id} data-inspector-tab-item="" title={"path" in tab.data ? tab.data.path : tab.title}
                  className={cn("group relative flex h-full min-w-[min(7rem,100cqi)] max-w-[min(12rem,100cqi)] shrink-0 items-center gap-1 pl-2 pr-1",
                    active ? "bg-bg text-text" : "text-muted hover:bg-surface-hover hover:text-text")}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    contextAnchorRef.current = event.currentTarget.querySelector('[role="tab"]');
                    setContextTabId(tab.id);
                  }}
                  onAuxClick={(event) => { if (event.button === 1) requestTabClose(tab.id); }}>
                  {active && <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-accent" />}
                  <Icon icon={tab.pinned ? Pin : File} size="sm" className={cn("shrink-0", tab.pinned && "text-accent")} />
                  <button type="button" role="tab" tabIndex={active ? 0 : -1} data-tab-index={index}
                    id={`${panelPrefix}-tab-${index}`} aria-selected={active} aria-controls={`${panelPrefix}-panel-${index}`}
                    aria-label={tab.pinned ? t("inspector.pinnedTab", { title: tab.title }) : undefined}
                    aria-haspopup="menu"
                    className="min-w-0 flex-1 truncate text-left text-ui-label outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    onClick={() => activateTab(tab.id)}
                    onKeyDown={(event) => {
                      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                        event.preventDefault();
                        contextAnchorRef.current = event.currentTarget;
                        setContextTabId(tab.id);
                      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                        event.preventDefault();
                        focusSibling(tab.id, event.key === "ArrowLeft" ? -1 : 1);
                      } else if (event.key === "Home" || event.key === "End") {
                        event.preventDefault();
                        focusTabAt(event.key === "Home" ? 0 : tabs.length - 1);
                      } else if (event.key === "Delete") {
                        event.preventDefault();
                        requestTabClose(tab.id);
                      }
                    }}>
                    {tab.title}
                  </button>
                  <IconButton icon={X} iconSize="xs" label={t("filePreview.closeTab", { filename: tab.title })}
                    size="compact" tabIndex={active ? 0 : -1} className={cn("preview-tab-close hover:bg-border hover:text-text",
                      !active && "text-transparent group-hover:text-muted group-focus-within:text-muted")}
                    onClick={() => requestTabClose(tab.id)} />
                </div>
              );
            })}
          </div>
        </div>
        {tabs.length > 1 && <OpenInspectorFiles tabs={entries} activeId={activeTabId} onCloseTab={requestTabClose}
          onActivate={(id) => { activateTab(id); focusActiveTab(); }}
          onCloseMany={(action) => {
            action();
            if (useUiStore.getState().inspectorTabs.length < 2) focusActiveTab();
          }} />}
        <div ref={layoutRef} className="shrink-0">
          <PreviewPaneControls embedded layoutControl={<PreviewLayoutMenu onFocusPreview={() => {
            lastFocusedRef.current = layoutRef.current?.querySelector('button[aria-haspopup="menu"]') ?? null;
            setExpandedTabId(activeTabId);
          }} />} />
        </div>
        {contextTab && <InspectorTabContextMenu tab={contextTab} tabs={entries} anchorRef={contextAnchorRef} cwd={cwd}
          onClose={(restoreFocus) => {
            setContextTabId(null);
            if (restoreFocus) window.requestAnimationFrame(() => {
              if (useUiStore.getState().inspectorCloseRequest) return;
              if (contextAnchorRef.current?.isConnected) contextAnchorRef.current.focus({ preventScroll: true });
              else focusActiveTab();
            });
          }} />}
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
              id={`${panelPrefix}-panel-${index}`}
              role={expanded ? "dialog" : "tabpanel"}
              aria-modal={expanded || undefined}
              aria-label={expanded ? title : undefined}
              aria-labelledby={expanded ? undefined : `${panelPrefix}-tab-${index}`}
              tabIndex={expanded ? -1 : undefined}
              hidden={!active}
              style={expanded ? { width: "92vw", height: "92vh", left: "4vw", top: "4vh" } : undefined}
              onKeyDownCapture={expanded ? handleExpandedPanelEscape : undefined}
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
                    visible={visible && active}
                    tabId={tab.id}
                    onClose={() => requestTabClose(tab.id)}
                    cwd={cwd}
                    sessionId={sessionId}
                    focused={expanded}
                    compactHeader
                    controls={expanded ? (
                      <IconButton icon={Minimize2} label={t("filePreview.exitFocus")} size="standard"
                        className="preview-touch-control" aria-pressed onClick={() => setExpandedTabId(null)} />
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
