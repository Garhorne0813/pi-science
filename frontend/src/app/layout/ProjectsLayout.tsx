import { blankComposerDraftKey } from "../../lib/client/session-key";
import { matchPath, Outlet, useLocation, useMatch } from "react-router-dom";
import { registerNavigationGuard } from "../../lib/navigation-guard";
import { useGuardedNavigation } from "./useGuardedNavigation";
import { SettingsMovedSectionRedirect } from "../../components/settings/SettingsMovedSectionRedirect";
import { lazy, Suspense, useState, useEffect, useRef, useCallback, useLayoutEffect } from "react";
import { useUiStore } from "../../lib/ui";
import { RightPane } from "../../components/inspector/RightPane";
import { PreviewPaneControls } from "../../components/inspector/PreviewPaneControls";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { useWorkspaceCwd, workspacePathLeaf } from "../../lib/workspace";
import { cn } from "../../lib/ui";
import { ChevronDown, ChevronsLeft, FolderOpen, PanelLeftOpen, Search } from "lucide-react";
import { IconButton } from "../../components/ui/Icon";
import { NARROW_MEDIA_QUERY, isNarrowViewport } from "../../lib/ui/viewport";
import {
  formatCommandPaletteShortcutHint,
  preloadCommandPalette,
  useCommandPaletteShortcut,
} from "../../components/command-palette/useCommandPaletteShortcut";

const WorkspaceProjectSwitcher = lazy(() =>
  import("../../components/sidebar/WorkspaceProjectSwitcher").then((module) => ({ default: module.WorkspaceProjectSwitcher })),
);
const WorkspaceCommandPalette = lazy(() =>
  import("../../components/command-palette/WorkspaceCommandPalette").then((module) => ({ default: module.WorkspaceCommandPalette })),
);

// Load workspace-only tabs and menus without adding them to the initial page graph.
const SidebarMainArea = lazy(() => import("../../components/sidebar/SidebarMainArea").then(module => ({ default: module.SidebarMainArea })));

// The settings bundle (dialog + tabs) only loads on first open.
const SettingsDialog = lazy(() => import("../../components/settings/SettingsDialog").then((m) => ({ default: m.SettingsDialog })));

const InspectorCloseDialog = lazy(() =>
  import("../../components/inspector/InspectorCloseDialog").then((module) => ({ default: module.InspectorCloseDialog })),
);

type InspectorTabsComponent = typeof import("../../components/inspector/InspectorTabs").InspectorTabs;
type InspectorTabsProps = React.ComponentProps<InspectorTabsComponent>;
type InspectorTabsModule = { default: InspectorTabsComponent };
type FileTreePaneComponent = typeof import("../../components/inspector/PreviewFileTreePane").PreviewFileTreePane;

const INSPECTOR_LOAD_TIMEOUT_MS = 15_000;
let inspectorTabsModule: Promise<InspectorTabsModule> | null = null;
let resolvedInspectorTabs: InspectorTabsComponent | null = null;

function loadInspectorTabs(): Promise<InspectorTabsModule> {
  if (!inspectorTabsModule) {
    const moduleRequest = import("../../components/inspector/InspectorTabs")
      .then((module) => {
        resolvedInspectorTabs = module.InspectorTabs;
        return { default: module.InspectorTabs };
      });
    inspectorTabsModule = new Promise<InspectorTabsModule>((resolve, reject) => {
      const timeoutId = window.setTimeout(
        () => reject(new Error("Preview module load timed out")),
        INSPECTOR_LOAD_TIMEOUT_MS,
      );
      void moduleRequest.then(
        (module) => {
          window.clearTimeout(timeoutId);
          resolve(module);
        },
        (error: unknown) => {
          window.clearTimeout(timeoutId);
          reject(error);
        },
      );
    })
      .catch((error: unknown) => {
        // Do not permanently cache a rejected chunk request. A fresh lazy
        // component can retry it from the preview's local error state.
        inspectorTabsModule = null;
        resolvedInspectorTabs = null;
        throw error;
      });
  }
  return inspectorTabsModule;
}

const InitialInspectorTabs = lazy(loadInspectorTabs);

/**
 * Lock the InspectorTabs component type for the lifetime of one mounted preview
 * instance inside a stable `<Suspense>` tree. When preload finished before the
 * preview opened, `TabsComponent` starts as the concrete module (zero Suspense
 * throttle); when opening raced ahead of preload, `TabsComponent` stays the
 * lazy wrapper across subsequent parent re-renders so open tabs, drafts, and
 * focus are never remounted.
 */
function InspectorTabsHost({
  lazyTabs,
  fallback,
  ...props
}: InspectorTabsProps & {
  lazyTabs: React.LazyExoticComponent<InspectorTabsComponent>;
  fallback: React.ReactNode;
}) {
  const [TabsComponent] = useState<React.ComponentType<InspectorTabsProps>>(
    () => resolvedInspectorTabs ?? lazyTabs,
  );
  return (
    <Suspense fallback={fallback}>
      <TabsComponent {...props} />
    </Suspense>
  );
}
import { useTranslation } from "react-i18next";
import { conversationSessionId } from "../../lib/conversation/session-route";
import { readLastConversation, rememberLastConversation } from "../../lib/conversation/last-conversation";
import { readResearchRoute } from "../../lib/conversation/research-return";

const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 420;

function workspaceForPath(pathname: string) {
  const cwd = matchPath({ path: "/workspace/:cwd", end: false }, pathname)?.params.cwd;
  if (!cwd) return null;
  try {
    return decodeURIComponent(cwd);
  } catch {
    return cwd;
  }
}

export function ProjectsLayout() {
  const { t } = useTranslation();
  const contextPanelCollapsed = useUiStore((s) => s.contextPanelCollapsed);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const previewPaneSide = useUiStore((s) => s.previewPaneSide);
  const setContextPanelCollapsed = useUiStore((s) => s.setContextPanelCollapsed);
  const inspectorOpen = useUiStore((s) => s.inspectorOpen);
  const inspectorCloseRequest = useUiStore((s) => s.inspectorCloseRequest);
  const inspectorTabs = useUiStore((s) => s.inspectorTabs);
  const activeInspectorTabId = useUiStore((s) => s.activeInspectorTabId);
  const inspectorMaximized = useUiStore((s) => s.inspectorMaximized);
  const fileTreeOpen = useUiStore((s) => s.fileTreeOpen);
  const setInspectorVisible = useUiStore((s) => s.setInspectorVisible);
  const setInspectorMaximized = useUiStore((s) => s.setInspectorMaximized);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const {
    open: commandPaletteOpen,
    hasOpened: commandPaletteLoaded,
    openPalette: openCommandPalette,
    setPaletteOpen: setCommandPaletteOpen,
  } = useCommandPaletteShortcut();
  const [LazyInspectorTabs, setLazyInspectorTabs] = useState(() => InitialInspectorTabs);
  const [inspectorLoadAttempt, setInspectorLoadAttempt] = useState(0);
  const [FileTreePane, setFileTreePane] = useState<FileTreePaneComponent | null>();
  const [fileTreeLoadAttempt, setFileTreeLoadAttempt] = useState(0);
  const [sidebarDragWidth, setSidebarDragWidth] = useState<number | null>(null);
  const [sidebarDragging, setSidebarDragging] = useState(false);
  const sidebarDragWidthRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const headerLinkRef = useRef<HTMLDivElement | null>(null);
  const focusBeforeExplicitExpand = useRef<HTMLButtonElement | null>(null);
  const focusBeforeExplicitClose = useRef<{ element: Element | null } | null>(null);
  const [narrowViewport, setNarrowViewport] = useState(isNarrowViewport);
  const location = useLocation();
  const isFilesPage = useMatch("/workspace/:cwd/files") !== null;
  const activeCwd = useWorkspaceCwd();
  const isWorkspace = !!activeCwd;
  const shellRef = useRef<HTMLDivElement>(null);
  const isProjectsHome = !isWorkspace && location.pathname === "/";
  const drawerOpen = isWorkspace && narrowViewport && !contextPanelCollapsed;
  const workspaceRoot = activeCwd ? `/workspace/${encodeURIComponent(activeCwd)}` : "";
  const activeConversationSessionId = conversationSessionId(location.pathname);
  useEffect(() => {
    if (activeCwd && activeConversationSessionId) rememberLastConversation(activeCwd, activeConversationSessionId);
  }, [activeConversationSessionId, activeCwd]);
  const isBlankConversationRoute = isWorkspace && (
    location.pathname === workspaceRoot || location.pathname === `${workspaceRoot}/new`
  );
  const isConversationRoute = isBlankConversationRoute
    || (isWorkspace && location.pathname.startsWith(`${workspaceRoot}/session/`));
  const isAuxiliaryWorkspaceRoute = isWorkspace && !isConversationRoute && !isFilesPage;
  // Keep the initial shell off the agent runtime graph: resolve the auxiliary
  // scope from the persisted source route and last-research fallback instead of
  // subscribing to the session store.
  const savedAuxiliaryRoute = activeCwd && isAuxiliaryWorkspaceRoute ? readResearchRoute(activeCwd) : null;
  const auxiliaryReferenceScope = savedAuxiliaryRoute
    ? savedAuxiliaryRoute.sessionId ?? savedAuxiliaryRoute.blankKey
    : activeCwd && isAuxiliaryWorkspaceRoute ? readLastConversation(activeCwd) ?? undefined : undefined;
  const fileReferenceScope = activeConversationSessionId
    ?? (activeCwd && isBlankConversationRoute ? blankComposerDraftKey(activeCwd, location.key) : undefined)
    ?? auxiliaryReferenceScope;
  const supportsFileTree = isWorkspace && !isFilesPage;
  const previewOnLeft = isWorkspace && previewPaneSide === "left";
  const hasActivePreview = !!activeInspectorTabId && inspectorTabs.length > 0;
  const showFileTree = supportsFileTree && fileTreeOpen;
  const shouldLoadFileTree = isConversationRoute || showFileTree;
  const showPreviewControls = supportsFileTree;
  const showPreviewPane = isWorkspace && inspectorOpen && (showFileTree || hasActivePreview);
  const showFloatingPreviewControls = (showPreviewControls || (isWorkspace && hasActivePreview)) && !showPreviewPane;
  const clampSidebarWidth = (width: number) => Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width));
  const beginSidebarResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    sidebarDragWidthRef.current = sidebarWidth;
    setSidebarDragging(true);
  };
  const resizeSidebar = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const sidebarLeft = event.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;
    const width = clampSidebarWidth(event.clientX - sidebarLeft);
    sidebarDragWidthRef.current = width;
    setSidebarDragWidth(width);
  };
  const finishSidebarResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (sidebarDragWidthRef.current !== null) {
      setSidebarWidth(sidebarDragWidthRef.current);
    }
    sidebarDragWidthRef.current = null;
    setSidebarDragWidth(null);
    setSidebarDragging(false);
  };

  const inspectorResolution = useRef<((allowed: boolean) => void) | null>(null);
  const { cancel: cancelNavigation } = useGuardedNavigation();

  const cancelWorkspaceExit = useCallback(() => {
    const resolve = inspectorResolution.current;
    inspectorResolution.current = null;
    resolve?.(false);
    cancelNavigation();
  }, [cancelNavigation]);

  // The shell owns the only router blocker. Pages register their own exit
  // conditions here, and the shell resolves them in order; React Router only
  // supports one active blocker.
  useEffect(() => registerNavigationGuard({
    id: "inspector-workspace-exit",
    order: 100,
    shouldBlock: ({ current, next }) => {
      const { inspectorTabs, inspectorOpen, inspectorMaximized } = useUiStore.getState();
      return (inspectorTabs.length > 0 || inspectorOpen || inspectorMaximized)
        && workspaceForPath(current.pathname) !== workspaceForPath(next.pathname);
    },
    resolve: () => new Promise<boolean>((resolve) => {
      inspectorResolution.current = resolve;
      useUiStore.getState().closeInspector();
      const state = useUiStore.getState();
      if (state.inspectorTabs.length === 0 && !state.inspectorCloseRequest) {
        inspectorResolution.current = null;
        resolve(true);
      }
    }),
  }), []);

  // A save already in flight keeps its original targets until it settles.
  useLayoutEffect(() => {
    if (!inspectorResolution.current) return;
    const { inspectorTabs, inspectorCloseRequest, closeInspector } = useUiStore.getState();
    if (inspectorTabs.length === 0 && !inspectorCloseRequest) {
      const resolve = inspectorResolution.current;
      inspectorResolution.current = null;
      resolve(true);
      return;
    }
    // A save or discard can remove some tabs and clear the request; keep
    // asking about the rest instead of leaving the navigation blocked forever.
    if (inspectorTabs.length > 0 && !inspectorCloseRequest) closeInspector();
  }, [inspectorTabs, inspectorCloseRequest]);

  // Start fetching the preview shell as soon as a workspace opens. File
  // clicks can then render immediately instead of paying for the whole
  // inspector module graph while showing an indefinite generic spinner.
  useEffect(() => {
    if (!isWorkspace) return;
    void loadInspectorTabs().catch(() => undefined);
  }, [isWorkspace]);

  useEffect(() => {
    if (!shouldLoadFileTree) return;
    let cancelled = false;
    // Warm the code when entering a conversation. Directory reads begin when the pane opens.
    void import("../../components/inspector/PreviewFileTreePane").then(
      ({ PreviewFileTreePane }) => { if (!cancelled) setFileTreePane(() => PreviewFileTreePane); },
      () => { if (!cancelled) setFileTreePane(null); },
    );
    return () => { cancelled = true; };
  }, [fileTreeLoadAttempt, shouldLoadFileTree]);

  useEffect(() => {
    if (!isWorkspace && inspectorMaximized) setInspectorMaximized(false);
  }, [inspectorMaximized, isWorkspace, setInspectorMaximized]);

  // A desktop sidebar left open becomes an overlay when the viewport crosses
  // the mobile breakpoint. Close it during that transition so it cannot cover
  // project cards or other primary content.
  useEffect(() => {
    const narrow = window.matchMedia(NARROW_MEDIA_QUERY);
    const collapseOnNarrow = (event: MediaQueryListEvent | MediaQueryList) => {
      setNarrowViewport(event.matches);
      if (event.matches) setContextPanelCollapsed(true);
    };
    collapseOnNarrow(narrow);
    narrow.addEventListener("change", collapseOnNarrow);
    return () => narrow.removeEventListener("change", collapseOnNarrow);
  }, [setContextPanelCollapsed]);

  useEffect(() => {
    if (isNarrowViewport()) setContextPanelCollapsed(true);
  }, [location.pathname, setContextPanelCollapsed]);

  const expandContextPanel = useCallback((trigger: HTMLButtonElement) => {
    focusBeforeExplicitExpand.current = document.activeElement === trigger ? trigger : null;
    setContextPanelCollapsed(false);
  }, [setContextPanelCollapsed]);

  const closeContextPanel = useCallback(() => {
    focusBeforeExplicitClose.current = { element: document.activeElement };
    setContextPanelCollapsed(true);
  }, [setContextPanelCollapsed]);

  useEffect(() => {
    if (drawerOpen) panelRef.current?.focus();
    if (!contextPanelCollapsed) {
      const trigger = focusBeforeExplicitExpand.current;
      focusBeforeExplicitExpand.current = null;
      if (!drawerOpen && trigger && (document.activeElement === trigger || document.activeElement === document.body)) {
        headerLinkRef.current?.focus();
      }
      return;
    }
    const pending = focusBeforeExplicitClose.current;
    focusBeforeExplicitClose.current = null;
    // Restore only after an explicit close, and preserve focus if another
    // control has already claimed it before this effect runs.
    if (pending && (document.activeElement === pending.element || document.activeElement === document.body)) {
      toggleRef.current?.focus();
    }
  }, [drawerOpen, contextPanelCollapsed]);

  useEffect(() => {
    if (!drawerOpen) return;
    // Listen on window, not document: a modal dialog (the delete confirmation,
    // Settings) registers its own window-level Escape handler and calls
    // preventDefault. Registration order then puts the dialog first, and this
    // handler skips an Escape the dialog already consumed instead of closing
    // the drawer out from under it.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); closeContextPanel(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, closeContextPanel]);

  useEffect(() => {
    const shell = shellRef.current;
    const viewport = window.visualViewport;
    if (!isWorkspace || !shell || !viewport) return;
    const updateViewport = () => {
      // Mobile browsers can resize or pan only the visual viewport for the
      // on-screen keyboard. Keep the workspace within that visible area.
      if (viewport.scale === 1 && viewport.height < window.innerHeight - 1) {
        shell.style.setProperty("--workspace-viewport-height", `${viewport.height}px`);
        shell.style.top = `${viewport.offsetTop}px`;
      } else {
        shell.style.removeProperty("--workspace-viewport-height");
        shell.style.removeProperty("top");
      }
    };
    updateViewport();
    viewport.addEventListener("resize", updateViewport);
    viewport.addEventListener("scroll", updateViewport);
    return () => {
      viewport.removeEventListener("resize", updateViewport);
      viewport.removeEventListener("scroll", updateViewport);
      shell.style.removeProperty("--workspace-viewport-height");
      shell.style.removeProperty("top");
    };
  }, [isWorkspace]);

  return (
    <div ref={shellRef} className="relative flex h-[var(--workspace-viewport-height,100dvh)] w-screen overflow-hidden bg-bg text-text">
      <a href="#main-content" inert={drawerOpen} aria-hidden={drawerOpen || undefined} className="fixed left-3 top-3 z-[200] -translate-y-20 rounded-input bg-accent-fill px-3 py-2 text-sm text-accent-fg transition-transform focus:translate-y-0">
        {t("common.skipToContent", { defaultValue: "Skip to content" })}
      </a>
      {/* The project workbench is full-width; workspace routes retain navigation. */}
      {!isProjectsHome && isWorkspace && <>
        {contextPanelCollapsed && <div data-workspace-sidebar-toggle-slot className="absolute left-0 top-0 z-40 h-12 w-12 md:relative md:h-full md:shrink-0">
          <button ref={toggleRef} type="button" aria-label={t("shell.expandContextPanel")} title={t("shell.expandContextPanel")} aria-controls="workspace-context-panel" aria-expanded={false} onClick={event => expandContextPanel(event.currentTarget)} className="absolute left-0 top-0 z-40 flex h-11 w-11 md:left-2 md:top-1.5 md:h-8 md:w-8 items-center justify-center rounded-input text-muted transition-colors hover:bg-surface-hover hover:text-text"><PanelLeftOpen size={18} /></button>
        </div>}
        <div data-context-panel-shade aria-hidden="true" hidden={!drawerOpen} onPointerDown={closeContextPanel} onMouseDown={(event) => event.preventDefault()} className={cn(!drawerOpen && "!hidden", "absolute inset-0 z-50 bg-black/45 md:hidden")} />
        <aside ref={panelRef} tabIndex={-1} id="workspace-context-panel" aria-label={t("sidebar.workspaceContent")} hidden={contextPanelCollapsed} className={cn(contextPanelCollapsed && "!hidden", "app-sidebar sidebar-enter absolute inset-y-0 left-0 z-[60] flex h-full shrink-0 flex-col overflow-hidden border-r border-faint md:relative md:z-auto")} style={{ width: sidebarDragWidth ?? sidebarWidth, maxWidth: "min(88vw, 420px)" }}>
          <div className="flex h-full min-h-0 flex-col px-3 py-3">
            <header className="mb-2.5 flex shrink-0 items-center gap-1.5">
              <div ref={headerLinkRef} tabIndex={-1} className="flex min-w-0 flex-1">
                <Suspense
                  fallback={
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 rounded-input px-2 py-1.5 text-left text-text transition-colors hover:bg-surface-hover"
                      aria-label={t("projects.switchProject")}
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-input bg-surface-2 text-muted"><FolderOpen size={15} /></span>
                      <span className="min-w-0 flex-1 truncate text-ui-body font-semibold tracking-[-0.015em]">{workspacePathLeaf(activeCwd)}</span>
                      <ChevronDown size={15} className="shrink-0 text-muted" />
                    </button>
                  }
                >
                  <WorkspaceProjectSwitcher cwd={activeCwd} />
                </Suspense>
              </div>
              <button
                type="button"
                aria-label={t("commandPalette.open")}
                title={`${t("commandPalette.open")} (${formatCommandPaletteShortcutHint()})`}
                onClick={openCommandPalette}
                onPointerEnter={preloadCommandPalette}
                onFocus={preloadCommandPalette}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-input p-0 text-muted transition-colors hover:bg-surface-hover hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Search size={13} aria-hidden="true" />
              </button>
              <IconButton icon={ChevronsLeft} label={t("shell.collapseContextPanel")} title={t("shell.collapseContextPanel")} aria-controls="workspace-context-panel" aria-expanded={!contextPanelCollapsed} onClick={closeContextPanel} className="hover:bg-surface-hover" />
            </header>
            <Suspense fallback={<div role="status" className="min-h-0 flex-1 p-2 text-ui-label text-muted">{t("inspector.loading")}</div>}>
              <SidebarMainArea key={activeCwd} cwd={activeCwd} />
            </Suspense>
          </div>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t("shell.resizeSidebar")}
              aria-valuemin={SIDEBAR_MIN_WIDTH}
              aria-valuemax={SIDEBAR_MAX_WIDTH}
              aria-valuenow={sidebarDragWidth ?? sidebarWidth}
              tabIndex={0}
              onPointerDown={beginSidebarResize}
              onPointerMove={resizeSidebar}
              onPointerUp={finishSidebarResize}
              onPointerCancel={finishSidebarResize}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const delta = event.key === "ArrowRight" ? 16 : -16;
                setSidebarWidth(clampSidebarWidth(sidebarWidth + delta));
              }}
              className={cn(
                "group absolute inset-y-0 right-0 z-40 hidden w-1.5 cursor-col-resize md:block",
                sidebarDragging && "bg-accent/10",
              )}
            >
              <div className="absolute inset-y-0 right-0 w-px bg-transparent transition-colors group-hover:bg-accent/50" />
            </div>
          </aside>
      </>}

      {/* Main */}
      <main id="main-content" tabIndex={-1} inert={drawerOpen} aria-hidden={drawerOpen || undefined} data-floating-preview-controls={showFloatingPreviewControls ? (supportsFileTree ? 2 : 1) : undefined} className={cn(
        "relative flex min-w-0 flex-1 flex-col overflow-hidden [container-type:inline-size]",
        showPreviewPane && inspectorMaximized && "hidden",
        previewOnLeft && "order-2",
      )}>
        <Outlet />
      </main>

      {showFloatingPreviewControls && <PreviewPaneControls inert={drawerOpen} showFileTreeToggle={supportsFileTree} />}

      {/* Inspector — only in workspace context */}
      {(showPreviewPane || hasActivePreview || showFileTree) && (
        <RightPane
          visible={showPreviewPane}
          inert={drawerOpen}
          side={previewOnLeft ? "left" : "right"}
          onMinimize={() => setInspectorVisible(false)}
        >
          <div className="relative flex h-full min-w-0 overflow-hidden">
            {showFileTree && activeCwd && (
              FileTreePane ? <FileTreePane cwd={activeCwd} conversationKey={fileReferenceScope} split={hasActivePreview} />
                : (
                  <div className="flex h-full flex-1 items-center justify-center gap-2 text-sm text-muted">
                    {FileTreePane === null ? (
                      <>
                        <span role="alert">{t("errors.somethingWentWrong")}</span>
                        <button
                          type="button"
                          className="rounded-input bg-surface-2 px-3 py-1 text-xs text-text hover:bg-surface"
                          onClick={() => {
                            setFileTreePane(undefined);
                            setFileTreeLoadAttempt((attempt) => attempt + 1);
                          }}
                        >
                          {t("common.tryAgain")}
                        </button>
                      </>
                    ) : <span role="status">{t("inspector.loading")}</span>}
                  </div>
                )
            )}
            {hasActivePreview && activeInspectorTabId && (
              <div className="h-full min-w-0 flex-1">
                <ErrorBoundary
                  key={inspectorLoadAttempt}
                  fallback={(
                    <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted">
                      <p>{t("errors.somethingWentWrong")}</p>
                      <button
                        type="button"
                        className="rounded-input bg-surface-2 px-3 py-1.5 text-xs text-text hover:bg-surface"
                        onClick={() => {
                          inspectorTabsModule = null;
                          resolvedInspectorTabs = null;
                          setLazyInspectorTabs(() => lazy(loadInspectorTabs));
                          setInspectorLoadAttempt((attempt) => attempt + 1);
                        }}
                      >
                        {t("common.tryAgain")}
                      </button>
                    </div>
                  )}
                >
                  <InspectorTabsHost
                    lazyTabs={LazyInspectorTabs}
                    fallback={<div className="flex h-full items-center justify-center text-sm text-muted">{t("inspector.loading")}</div>}
                    tabs={inspectorTabs}
                    activeTabId={activeInspectorTabId}
                    cwd={activeCwd || undefined}
                    sessionId={activeConversationSessionId}
                    visible={showPreviewPane}
                    showFileTreeToggle={supportsFileTree}
                  />
                </ErrorBoundary>
              </div>
            )}
          </div>
        </RightPane>
      )}

      {inspectorCloseRequest && (
        <Suspense fallback={null}>
          <InspectorCloseDialog onCancel={cancelWorkspaceExit} />
        </Suspense>
      )}

      {/* Settings dialog — floats above every page, one instance only */}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsMovedSectionRedirect />
          <SettingsDialog />
        </Suspense>
      )}
      {commandPaletteLoaded && (
        <Suspense fallback={null}>
          <WorkspaceCommandPalette
            isOpen={commandPaletteOpen}
            onOpenChange={setCommandPaletteOpen}
            cwd={activeCwd || null}
          />
        </Suspense>
      )}
    </div>
  );
}
