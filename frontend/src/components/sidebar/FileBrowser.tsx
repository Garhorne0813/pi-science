import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMediaQuery, useTreeFocus } from "@astryxdesign/core/hooks";
import { AtSign, MoreHorizontal, Folder, FolderOpen, ChevronRight, ChevronDown, RefreshCw, FolderPlus, FilePlus, Loader2, Search, X, ListFilter, Link2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { cn, copyTextToClipboard, useUiStore } from "../../lib/ui";
import { randomUUID } from "../../lib/client/random-id";
import { pinnedFileInspector, previewKindForName } from "../../lib/artifacts";
import { preloadTablePreview } from "../inspector/table-preview-loader";
import { useLightweightPreview } from "../inspector/use-lightweight-preview";
import { absoluteWorkspacePath } from "../../lib/files/workspace-path";
import { SIDEBAR_FILE_LIMIT, downloadWorkspaceFile, sortFileEntries, subscribeWorkspaceFileEvents, workspaceFiles, type WorkspaceGitLineStats } from "../../lib/workspace";
import { baseName, createDraft, editErrorFor, parentDir, planCommit, projectEditRows, renameDraft, type EditRow, type FileKind, type InlineEditDraft } from "../../lib/workspace/inline-file-edit";
import { useFeedback } from "../feedback/feedback-context";
import { ErrorState } from "../ui/controls";
import { iconForFile } from "../files/file-icon";
import { InlineNameInput } from "../files/InlineNameInput";
import { refreshInspectorAfterRename } from "../files/refresh-inspector-after-rename";
import { FileContextMenu, type ContextPoint, type FileListEntry } from "./FileContextMenu";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { Icon } from "../ui/Icon";
import { ApiError, apiRequest } from "../../lib/client/api";
import { writeWorkspaceReferenceDrag } from "../../lib/files";
import { FileTreeSticky } from "./FileTreeSticky";
import { activeFileTreeGroup, indexFileTree, isTreeDescendant, projectStickyRows, treeRowKey } from "./file-tree-layout";
import { MAX_ANIMATED_TREE_ROWS, projectFileTreeMotion, useFileTreeMotion, type FileTreeRenderRow } from "./use-file-tree-motion";

interface DirState { entries: FileListEntry[]; loading: boolean; error: string | null }
interface TreeEntry extends FileListEntry { depth: number; displayName?: string; compactRootPath?: string }

function gitStatusPriority(status: string): number {
  if (status.includes("U")) return 5;
  if (status.includes("D")) return 4;
  if (status.includes("M") || status.includes("R")) return 3;
  if (status.includes("A") || status === "??") return 2;
  return 1;
}

function buildGitStatusIndex(statuses: Record<string, string>): Map<string, string> {
  const index = new Map<string, string>();
  const add = (path: string, status: string) => {
    const current = index.get(path);
    if (!current || gitStatusPriority(status) > gitStatusPriority(current)) index.set(path, status);
  };
  for (const [path, status] of Object.entries(statuses)) {
    add(path, status);
    let directory = parentDir(path);
    while (directory) {
      add(directory, status);
      directory = parentDir(directory);
    }
  }
  return index;
}

function buildGitStatsIndex(stats: Record<string, WorkspaceGitLineStats>): Map<string, WorkspaceGitLineStats> {
  const index = new Map<string, WorkspaceGitLineStats>();
  const add = (path: string, value: WorkspaceGitLineStats) => {
    const current = index.get(path) ?? { additions: 0, deletions: 0 };
    index.set(path, {
      additions: current.additions + value.additions,
      deletions: current.deletions + value.deletions,
    });
  };
  for (const [path, value] of Object.entries(stats)) {
    add(path, value);
    let directory = parentDir(path);
    while (directory) {
      add(directory, value);
      directory = parentDir(directory);
    }
  }
  return index;
}

function gitStatusMarker(status: string): string {
  if (status === "??") return "?";
  return status.split("").find((character) => character !== " ") ?? "M";
}

function gitStatusLabelKey(status: string): string {
  if (status === "??") return "files.gitUntracked";
  if (status.includes("U")) return "files.gitConflicted";
  if (status.includes("D")) return "files.gitDeleted";
  if (status.includes("R")) return "files.gitRenamed";
  if (status.includes("M")) return "files.gitModified";
  if (status.includes("A")) return "files.gitAdded";
  return "files.gitChanged";
}
const FILE_BROWSER_MIN_HEIGHT = 112;
const FILE_BROWSER_MAX_HEIGHT = 560;
const SIDEBAR_FIXED_CONTENT_HEIGHT = 240;

function clampFileBrowserHeight(height: number, containerHeight?: number) {
  const availableHeight = containerHeight
    ? Math.max(FILE_BROWSER_MIN_HEIGHT, containerHeight - SIDEBAR_FIXED_CONTENT_HEIGHT)
    : FILE_BROWSER_MAX_HEIGHT;
  return Math.min(FILE_BROWSER_MAX_HEIGHT, availableHeight, Math.max(FILE_BROWSER_MIN_HEIGHT, height));
}

export function FileBrowser({
  cwd,
  embedded = false,
  active = true,
  mode = "sidebar",
  fileType = "all",
  conversationKey,
}: {
  cwd: string;
  embedded?: boolean;
  active?: boolean;
  mode?: "sidebar" | "page" | "pane";
  fileType?: "all" | "notebook";
  conversationKey?: string | null;
}) {
  const { t } = useTranslation();
  const { confirm, toast } = useFeedback();
  const coarsePointer = useMediaQuery("(pointer: coarse)", false);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)", false);
  const lightweight = useLightweightPreview();
  const fullTreeMode = mode === "page" || mode === "pane";
  const [entries, setEntries] = useState<FileListEntry[]>([]);
  // One inline name editor at a time, so no combination of state can render two inputs.
  const [draft, setDraft] = useState<InlineEditDraft | null>(null);
  // Mirrored synchronously: Escape must beat the unmount blur, and Enter plus
  // blur must not submit the same draft twice.
  const draftRef = useRef<InlineEditDraft | null>(null);
  const updateDraft = (next: InlineEditDraft | null) => { draftRef.current = next; setDraft(next); };
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [readyCwd, setReadyCwd] = useState<string | null>(null);
  const [gitRefresh, setGitRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const visible = embedded || expanded;
  const shouldPoll = active && visible;
  const [contextMenu, setContextMenu] = useState<{ entry: FileListEntry; point: ContextPoint } | null>(null);
  const [openFolders, setOpenFolders] = useState<Set<string>>(new Set());
  const [folderStates, setFolderStates] = useState<Map<string, DirState>>(new Map());
  const openFoldersRef = useRef<Set<string>>(new Set());
  const rootRef = useRef<HTMLDivElement>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const attachScroller = useCallback((node: HTMLElement | Window | null) => {
    if (node === null || node instanceof HTMLElement) setScroller(node);
  }, []);
  const folderVersions = useRef(new Map<string, number>());
  const pendingFolders = useRef(new Map<string, number>());
  const folderSequence = useRef(0);
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const displayedEntriesRef = useRef<TreeEntry[]>([]);
  const resizeStartRef = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  // Root refreshes and individual folder toggles have independent lifetimes.
  const requestTokenRef = useRef(0);
  // Quiet polling participates in result freshness, but must not take ownership
  // of the foreground loading indicator. Otherwise a poll that supersedes a
  // visible request can leave the refresh icon spinning forever.
  const visibleLoadTokenRef = useRef<number | null>(null);
  // The `work/` folder auto-opens only once per workspace, so a later revision
  // refresh does not fight a user who deliberately closed it.
  const initializedRef = useRef(false);
  const openInspector = useUiStore((s) => s.openInspector);
  const activePreviewPath = useUiStore((s) => {
    const inspector = s.inspectorData;
    if (!inspector || (inspector.variant !== "file" && inspector.variant !== "notebook-file")) return null;
    return !inspector.cwd || inspector.cwd === cwd ? inspector.path : null;
  });
  const addWorkspaceReference = useUiStore((s) => s.addWorkspaceReference);
  const removeWorkspaceReference = useUiStore((s) => s.removeWorkspaceReference);
  const workspaceReferences = useUiStore((s) => s.workspaceReferences);
  const canReference = conversationKey != null;
  const referencedPaths = useMemo(() => new Set(workspaceReferences
    .filter((reference) => canReference && reference.cwd === cwd && reference.conversationKey === conversationKey)
    .map((reference) => reference.path)), [canReference, conversationKey, cwd, workspaceReferences]);
  const fileTreeReveal = useUiStore((s) => s.fileTreeReveal);
  const clearFileTreeReveal = useUiStore((s) => s.clearFileTreeReveal);
  const fileBrowserHeight = useUiStore((s) => s.sidebarFileBrowserHeight);
  const setFileBrowserHeight = useUiStore((s) => s.setSidebarFileBrowserHeight);
  const fileRevision = useRuntimeStore((s) => s.fileRevision);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);

  const [dropTarget, setDropTarget] = useState<{ path: string; valid: boolean } | null>(null);
  const [hoveredPath, setHoveredPath] = useState<string | null>(null);
  const [uploadStatus, setUploadStatus] = useState("");
  const [uploading, setUploading] = useState(false);
  const uploadRef = useRef<AbortController | null>(null);
  const recentRootPathsRef = useRef<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FileListEntry[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [watchConnected, setWatchConnected] = useState(false);
  const [gitStatuses, setGitStatuses] = useState<Record<string, string>>({});
  const [gitStats, setGitStats] = useState<Record<string, WorkspaceGitLineStats>>({});
  const [gitRepository, setGitRepository] = useState(false);
  const [changedOnly, setChangedOnly] = useState(false);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  // A row can be outside the Virtuoso window when Home/End or reveal asks for
  // it. Remember the request; the row's ref callback focuses it the moment it
  // mounts. No frame polling: mounting is the event.
  const pendingRowFocusRef = useRef<{ path: string; phase: "reveal" | "collapse" | "mount" } | null>(null);
  const cancelTreeRowFocus = useCallback(() => { pendingRowFocusRef.current = null; }, []);
  const requestTreeRowFocus = useCallback((path: string) => {
    const mountedRow = rowRefs.current.get(path);
    if (mountedRow?.isConnected) {
      pendingRowFocusRef.current = null;
      mountedRow.focus();
      return true;
    }
    pendingRowFocusRef.current = { path, phase: "mount" };
    return false;
  }, []);
  const attachTreeRow = useCallback((path: string, node: HTMLButtonElement | null) => {
    if (!node) {
      rowRefs.current.delete(path);
      return;
    }
    rowRefs.current.set(path, node);
    if (pendingRowFocusRef.current?.path === path && pendingRowFocusRef.current.phase === "mount") {
      pendingRowFocusRef.current = null;
      node.focus();
    }
  }, []);
  // Any new focus destination supersedes the pending request. Virtualized
  // rows can park focus on <body> while they unmount.
  useEffect(() => {
    const handleFocusIn = (event: FocusEvent) => {
      if (event.target !== document.body) cancelTreeRowFocus();
    };
    document.addEventListener("focusin", handleFocusIn);
    return () => document.removeEventListener("focusin", handleFocusIn);
  }, [cancelTreeRowFocus]);
  const revealRequestRef = useRef<AbortController | null>(null);
  const [revealPath, setRevealPath] = useState<string | null>(null);
  useLayoutEffect(() => () => {
    revealRequestRef.current?.abort();
    pendingRowFocusRef.current = null;
  }, [cwd]);

  const [locatedPath, setLocatedPath] = useState<string | null>(null);
  const gitStatusIndex = useMemo(() => buildGitStatusIndex(gitStatuses), [gitStatuses]);
  const gitStatsIndex = useMemo(() => buildGitStatsIndex(gitStats), [gitStats]);
  const normalizedSearch = searchQuery.trim();
  const motionEnabled = visible && active && !reducedMotion && !normalizedSearch;
  const motionIdentity = useMemo(
    () => ({ cwd, mode, changedOnly, fileType, normalizedSearch, motionEnabled }),
    [cwd, mode, changedOnly, fileType, normalizedSearch, motionEnabled],
  );
  const currentMotionIdentity = useRef(motionIdentity);
  currentMotionIdentity.current = motionIdentity;
  const motion = useFileTreeMotion<TreeEntry>(rootRef, motionEnabled, motionIdentity);
  const resetMotion = motion.reset;

  useEffect(() => {
    setDropTarget(null);
    setUploadStatus("");
    setUploading(false);
    setSearchQuery("");
    setSearchResults([]);
    setGitStatuses({});
    setGitStats({});
    setGitRepository(false);
    setChangedOnly(false);
    setFocusedPath(null);
    setLocatedPath(null);
    setRevealPath(null);
    pendingRowFocusRef.current = null;
    recentRootPathsRef.current = [];
    return () => {
      uploadRef.current?.abort();
      uploadRef.current = null;
    };
  }, [cwd]);

  useEffect(() => {
    const clear = () => setDropTarget(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") clear(); };
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    window.addEventListener("blur", clear);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
      window.removeEventListener("blur", clear);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => { if (!shouldPoll) setDropTarget(null); }, [shouldPoll]);

  const availableContainerHeight = () => rootRef.current?.parentElement?.getBoundingClientRect().height;
  const displayedHeight = clampFileBrowserHeight(dragHeight ?? fileBrowserHeight);

  useEffect(() => {
    if (!resizing) return;
    const handlePointerMove = (event: PointerEvent) => {
      const start = resizeStartRef.current;
      if (!start || event.pointerId !== start.pointerId) return;
      setDragHeight(clampFileBrowserHeight(start.height + start.y - event.clientY, availableContainerHeight()));
    };
    const finishResize = (event: PointerEvent) => {
      const start = resizeStartRef.current;
      if (!start || event.pointerId !== start.pointerId) return;
      const height = clampFileBrowserHeight(start.height + start.y - event.clientY, availableContainerHeight());
      setFileBrowserHeight(height);
      resizeStartRef.current = null;
      setDragHeight(null);
      setResizing(false);
    };
    const cancelResize = (event: PointerEvent) => {
      const start = resizeStartRef.current;
      if (!start || event.pointerId !== start.pointerId) return;
      resizeStartRef.current = null;
      setDragHeight(null);
      setResizing(false);
    };
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finishResize);
    window.addEventListener("pointercancel", cancelResize);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishResize);
      window.removeEventListener("pointercancel", cancelResize);
    };
  }, [resizing, setFileBrowserHeight]);

  const loadFiles = useCallback(async (signal?: AbortSignal, quiet = false, refreshGit = false) => {
    const token = ++requestTokenRef.current;
    if (!quiet) {
      visibleLoadTokenRef.current = token;
      setLoading(true);
      setLoadError(null);
    }
    try {
      const rootEntries = fullTreeMode
        ? (await workspaceFiles.directory(cwd, "", signal)).entries
        : await workspaceFiles.sidebar(cwd, signal, recentRootPathsRef.current);
      if (token !== requestTokenRef.current || signal?.aborted) return;
      setEntries(rootEntries);
      setLoadError(null);
      if (!initializedRef.current && token === visibleLoadTokenRef.current) {
        visibleLoadTokenRef.current = null;
        setLoading(false);
      }

      // Re-read every folder that is currently expanded (not just work/), so
      // files created by a finished turn show up everywhere the user is looking.
      const dirs = [...openFoldersRef.current].filter((path) => !pendingFolders.current.has(path));
      const versions = new Map(folderVersions.current);
      const results = await Promise.all(dirs.map(async (dir) => {
        try {
          return { dir, result: await workspaceFiles.directory(cwd, dir, signal) };
        } catch (error) {
          return { dir, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      if (token !== requestTokenRef.current || signal?.aborted) return;
      setFolderStates((prev) => {
        const next = new Map(prev);
        for (const item of results) {
          if (!openFoldersRef.current.has(item.dir) || folderVersions.current.get(item.dir) !== versions.get(item.dir)) continue;
          if ("result" in item && item.result) next.set(item.dir, { entries: item.result.entries, loading: false, error: null });
          else next.set(item.dir, { entries: prev.get(item.dir)?.entries ?? [], loading: false, error: "error" in item ? item.error : "unknown error" });
        }
        return next;
      });

      // First load per workspace: surface the `work/` folder automatically.
      if (!initializedRef.current) {
        initializedRef.current = true;
        const work = rootEntries.find((e) => e.isDir && e.name === "work");
        if (work && !openFoldersRef.current.has(work.path)) {
          setOpenFolders((prev) => { const next = new Set(prev); next.add(work.path); return next; });
          openFoldersRef.current.add(work.path);
          setFolderStates((prev) => { const next = new Map(prev); next.set(work.path, { entries: [], loading: true, error: null }); return next; });
          const version = folderVersions.current.get(work.path);
          try {
            const result = await workspaceFiles.directory(cwd, work.path, signal);
            if (token !== requestTokenRef.current || signal?.aborted) return;
            setFolderStates((prev) => {
              const next = new Map(prev);
              if (!next.get(work.path)?.loading || folderVersions.current.get(work.path) !== version) return next;
              next.set(work.path, { entries: result.entries, loading: false, error: null });
              return next;
            });
          } catch (error) {
            if (token !== requestTokenRef.current || signal?.aborted) return;
            setFolderStates((prev) => {
              const next = new Map(prev);
              if (!next.get(work.path)?.loading || folderVersions.current.get(work.path) !== version) return next;
              next.set(work.path, { entries: [], loading: false, error: error instanceof Error ? error.message : String(error) });
              return next;
            });
          }
        }
      }
    } catch (error) {
      // A stale request must not publish a failure over a newer listing.
      if (token === requestTokenRef.current && !signal?.aborted) {
        const message = error instanceof Error ? error.message : t("files.loadError");
        setLoadError(message);
        toast(message, "error");
      }
    } finally {
      if (token === requestTokenRef.current && !signal?.aborted) {
        setReadyCwd(cwd);
        if (refreshGit) setGitRefresh((revision) => revision + 1);
      }
      if (!quiet && token === visibleLoadTokenRef.current) {
        visibleLoadTokenRef.current = null;
        setLoading(false);
      }
    }
  }, [cwd, fullTreeMode, t, toast]);

  useLayoutEffect(() => () => {
    requestTokenRef.current += 1;
    folderVersions.current.clear();
    pendingFolders.current.clear();
  }, [cwd]);

  // Reset per-workspace state when the cwd changes.
  useEffect(() => {
    initializedRef.current = false;
    requestTokenRef.current += 1;
    setReadyCwd(null);
    setLoadError(null);
    setSearchError(null);
    openFoldersRef.current = new Set();
    setOpenFolders(new Set());
    setFolderStates(new Map());
    updateDraft(null);
  }, [cwd]);

  useEffect(() => {
    if (!shouldPoll) return;
    const controller = new AbortController();
    void loadFiles(controller.signal, false, true);
    return () => controller.abort();
  }, [shouldPoll, fileRevision, loadFiles]);

  const loadGitStatus = useCallback(async (signal?: AbortSignal) => {
    if (!fullTreeMode) return;
    try {
      const status = await workspaceFiles.gitStatus(cwd, signal);
      if (!signal?.aborted) {
        setGitRepository(status.repository);
        setGitStatuses(status.repository ? status.entries : {});
        setGitStats(status.repository ? status.stats : {});
      }
    } catch {
      // Keep the previous badges until a fresh response is available.
    }
  }, [cwd, fullTreeMode]);

  useEffect(() => {
    if (!shouldPoll || readyCwd !== cwd) return;
    const controller = new AbortController();
    void loadGitStatus(controller.signal);
    return () => controller.abort();
  }, [cwd, gitRefresh, loadGitStatus, readyCwd, shouldPoll]);

  useEffect(() => {
    if (!shouldPoll || readyCwd !== cwd) return;
    const controller = new AbortController();
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const changedDirectories = new Set<string>();
    let refreshWorkspace = false;
    const unsubscribe = subscribeWorkspaceFileEvents(cwd, (event, connected) => {
      setWatchConnected(connected);
      if (!event) return;
      if (event.type === "rename" || !event.path) refreshWorkspace = true;
      else changedDirectories.add(parentDir(event.path));
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (refreshWorkspace) workspaceFiles.invalidate(cwd);
        else {
          for (const directory of changedDirectories) workspaceFiles.invalidate(cwd, directory);
        }
        workspaceFiles.invalidateGitStatus(cwd);
        changedDirectories.clear();
        refreshWorkspace = false;
        void loadFiles(controller.signal, true, true);
      }, 150);
    });
    return () => {
      controller.abort();
      unsubscribe();
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      setWatchConnected(false);
    };
  }, [cwd, loadFiles, readyCwd, shouldPoll]);

  // Keep a low-frequency safety net while the watcher is healthy; fall back to
  // the old fast poll when the platform cannot establish a recursive watcher.
  useEffect(() => {
    if (!shouldPoll) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadFiles(undefined, true);
    }, watchConnected ? 30_000 : 2_000);
    return () => window.clearInterval(id);
  }, [shouldPoll, loadFiles, watchConnected]);

  useEffect(() => {
    if (!fullTreeMode || !normalizedSearch) {
      setSearchResults([]);
      setSearchLoading(false);
      setSearchError(null);
      return;
    }
    const controller = new AbortController();
    // Treat the debounce window as loading; otherwise an empty result flashes
    // before the search has actually run.
    setSearchLoading(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void workspaceFiles.search(cwd, normalizedSearch, controller.signal)
        .then((results) => {
          if (controller.signal.aborted) return;
          setSearchResults(results);
          setSearchError(null);
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : t("files.searchError");
          // The previous query's rows no longer describe this search.
          setSearchResults([]);
          setSearchError(message);
          toast(message, "error");
        })
        .finally(() => { if (!controller.signal.aborted) setSearchLoading(false); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [cwd, normalizedSearch, fullTreeMode, searchAttempt, t, toast]);

  const retrySearch = () => setSearchAttempt((attempt) => attempt + 1);

  const handleClick = (entry: TreeEntry) => {
    if (entry.isDir) {
      if (normalizedSearch) {
        void revealFolder(entry.path);
        return;
      }
      toggleFolder(entry.compactRootPath ?? entry.path);
      return;
    }
    if (!lightweight && previewKindForName(entry.name) === "table") {
      void preloadTablePreview().catch(() => undefined);
    }
    // File-tree clicks resolve the newest published version first so the
    // inspector shows the version badge and diff controls for artifacts.
    void pinnedFileInspector(entry.path, entry.name, undefined, cwd).then((inspector) => openInspector(inspector));
  };

  const revealTreePath = useCallback(async (targetPath: string, targetIsDirectory = false) => {
    resetMotion();
    revealRequestRef.current?.abort();
    const request = new AbortController();
    revealRequestRef.current = request;
    setRevealPath(null);
    pendingRowFocusRef.current = { path: targetPath, phase: "reveal" };
    const parts = targetPath.split("/").filter(Boolean);
    const directoryParts = targetIsDirectory ? parts : parts.slice(0, -1);
    const ancestors = directoryParts.map((_, index) => directoryParts.slice(0, index + 1).join("/"));
    setSearchQuery("");
    setChangedOnly(false);
    const version = ++folderSequence.current;
    for (const path of ancestors) {
      pendingFolders.current.delete(path);
      folderVersions.current.set(path, version);
    }
    openFoldersRef.current = new Set([...openFoldersRef.current, ...ancestors]);
    setOpenFolders(new Set(openFoldersRef.current));
    const results = await Promise.all(ancestors.map(async (path) => {
      try { return { path, result: await workspaceFiles.directory(cwd, path, request.signal) }; }
      catch (error) { return { path, error: error instanceof Error ? error.message : String(error) }; }
    }));
    if (request.signal.aborted) return;
    setFolderStates((previous) => {
      const next = new Map(previous);
      for (const item of results) {
        if (folderVersions.current.get(item.path) !== version) continue;
        if ("result" in item && item.result) next.set(item.path, { entries: item.result.entries, loading: false, error: null });
        else next.set(item.path, { entries: [], loading: false, error: "error" in item ? item.error : t("files.loadError") });
      }
      return next;
    });
    if (folderSequence.current === version) setRevealPath(targetPath);
  }, [cwd, resetMotion, t]);

  const revealFolder = (dirPath: string) => revealTreePath(dirPath, true);

  useEffect(() => {
    if (!fullTreeMode || !fileTreeReveal || fileTreeReveal.cwd !== cwd) return;
    clearFileTreeReveal(fileTreeReveal.id);
    void revealTreePath(fileTreeReveal.path);
  }, [clearFileTreeReveal, cwd, fileTreeReveal, fullTreeMode, revealTreePath]);

  const toggleFolder = async (dirPath: string, interactive = true) => {
    setRevealPath(null);
    if (pendingRowFocusRef.current?.phase === "reveal") cancelTreeRowFocus();

    const isClosing = openFoldersRef.current.has(dirPath);
    const token = ++folderSequence.current;
    folderVersions.current.set(dirPath, token);
    const nextOpen = new Set(openFoldersRef.current);
    if (isClosing) nextOpen.delete(dirPath); else nextOpen.add(dirPath);
    openFoldersRef.current = nextOpen;
    setOpenFolders(nextOpen);
    if (isClosing) {
      pendingFolders.current.delete(dirPath);
      if (interactive) motion.collapse(dirPath, rows);
      else motion.stop(dirPath);
      const edit = draftRef.current?.edit;
      const editPath = edit?.mode === "rename" ? edit.path : edit?.dir;
      const hidesEditor = editPath && (isTreeDescendant(editPath, dirPath) || (edit?.mode === "create" && editPath === dirPath));
      if (hidesEditor) updateDraft(null);
      if (hidesEditor || (focusedPath && isTreeDescendant(focusedPath, dirPath))) {
        const ownsFocus = scroller?.contains(document.activeElement);
        setFocusedPath(dirPath);
        if (ownsFocus) pendingRowFocusRef.current = { path: dirPath, phase: "collapse" };
      }
      // Reopening re-reads the directory. The motion snapshot is presentation only.
      setFolderStates((prev) => { const next = new Map(prev); next.delete(dirPath); return next; });
      return;
    }
    if (!interactive) motion.stop(dirPath);
    else if (motion.transitions.current.has(dirPath)) motion.run(dirPath, 1);
    pendingFolders.current.set(dirPath, token);
    setFolderStates((prev) => { const next = new Map(prev); next.set(dirPath, { entries: prev.get(dirPath)?.entries ?? [], loading: true, error: null }); return next; });
    try {
      const loaded = new Map<string, DirState>();
      const compactPaths: string[] = [];
      let currentPath = dirPath;
      let result = await workspaceFiles.directory(cwd, currentPath);
      loaded.set(currentPath, { entries: result.entries, loading: false, error: null });
      // Page mode follows a bounded chain of single-child directories. The
      // renderer folds the loaded chain into one row, matching IDE compact folders.
      if (fullTreeMode) {
        for (let depth = 0; depth < 12; depth += 1) {
          const visibleEntries = fileType === "notebook"
            ? result.entries.filter((entry) => entry.isDir || entry.name.toLowerCase().endsWith(".ipynb"))
            : result.entries;
          if (visibleEntries.length !== 1 || !visibleEntries[0]?.isDir) break;
          currentPath = visibleEntries[0].path;
          compactPaths.push(currentPath);
          result = await workspaceFiles.directory(cwd, currentPath);
          loaded.set(currentPath, { entries: result.entries, loading: false, error: null });
        }
      }
      if (pendingFolders.current.get(dirPath) !== token) return;
      pendingFolders.current.delete(dirPath);
      if (interactive && currentMotionIdentity.current === motionIdentity && motion.enabled) {
        const visibleCount = result.entries.length;
        if (visibleCount <= MAX_ANIMATED_TREE_ROWS) motion.run(dirPath, 1, { listingRows: rowsRef.current });
        else motion.stop(dirPath);
      }
      if (compactPaths.length) {
        const compactOpen = new Set(openFoldersRef.current);
        for (const path of compactPaths) {
          if ((folderVersions.current.get(path) ?? 0) > token) continue;
          folderVersions.current.set(path, token);
          compactOpen.add(path);
        }
        openFoldersRef.current = compactOpen;
        setOpenFolders(compactOpen);
      }
      setFolderStates((prev) => {
        const next = new Map(prev);
        if (!next.get(dirPath)?.loading) return next;
        for (const [path, state] of loaded) {
          if ((folderVersions.current.get(path) ?? 0) <= token) next.set(path, state);
        }
        return next;
      });
    } catch (error) {
      if (pendingFolders.current.get(dirPath) !== token) return;
      pendingFolders.current.delete(dirPath);
      motion.stop(dirPath);
      setFolderStates((prev) => {
        const next = new Map(prev);
        const current = next.get(dirPath);
        if (!current || !current.loading) return next;
        next.set(dirPath, { entries: [], loading: false, error: error instanceof Error ? error.message : String(error) });
        return next;
      });
    }
  };

  const folderEntries = useMemo(() => {
    const seen = new Set<string>();
    const visibleItems = (items: FileListEntry[]) => items.filter((entry) =>
      (fileType === "all" || entry.isDir || entry.name.toLowerCase().endsWith(".ipynb"))
      && (!changedOnly || gitStatusIndex.has(entry.path)));
    const build = (items: FileListEntry[], depth: number): TreeEntry[] => {
      const row: TreeEntry[] = [];
      // Directories first in each level; sorting the flattened result would break nesting.
      for (const entry of sortFileEntries(visibleItems(items))) {
        if (seen.has(entry.path)) continue;
        seen.add(entry.path);
        let displayed = entry;
        let displayName = entry.name;
        if (fullTreeMode && entry.isDir && openFolders.has(entry.path)) {
          for (let compactDepth = 0; compactDepth < 12; compactDepth += 1) {
            const state = folderStates.get(displayed.path);
            const children = state && !state.loading && !state.error ? visibleItems(state.entries) : [];
            const child = children.length === 1 && children[0]?.isDir && openFolders.has(children[0].path) ? children[0] : null;
            if (!child) break;
            seen.add(child.path);
            displayed = child;
            displayName += `/${child.name}`;
          }
        }
        row.push({ ...displayed, depth, displayName, compactRootPath: displayed.path === entry.path ? undefined : entry.path });
        if (displayed.isDir && openFolders.has(displayed.path)) {
          const state = folderStates.get(displayed.path);
          if (state && !state.loading && !state.error) row.push(...build(state.entries, depth + 1));
        }
      }
      return row;
    };
    return build(entries, 0);
  }, [changedOnly, entries, fileType, folderStates, gitStatusIndex, openFolders, fullTreeMode]);

  const displayedEntries = useMemo(() => normalizedSearch
    ? searchResults
      .filter((entry) => (fileType === "all" || entry.isDir || entry.name.toLowerCase().endsWith(".ipynb"))
        && (!changedOnly || gitStatusIndex.has(entry.path)))
      .map((entry): TreeEntry => ({ ...entry, depth: 0 }))
    : folderEntries, [changedOnly, fileType, folderEntries, gitStatusIndex, normalizedSearch, searchResults]);
  displayedEntriesRef.current = displayedEntries;
  const logicalRows = useMemo(() => projectEditRows(displayedEntries, draft), [displayedEntries, draft]);
  const layout = useMemo(() => indexFileTree(displayedEntries), [displayedEntries]);
  const activeGroup = normalizedSearch ? undefined : activeFileTreeGroup(layout.directories, activePreviewPath, focusedPath);
  const rows = useMemo(() => {
    // Progress is written directly to CSS. Reproject when a transition starts or ends.
    void motion.revision;
    return projectFileTreeMotion(logicalRows, motion.enabled ? motion.transitions.current : new Map(), layout.bounds);
  }, [layout.bounds, logicalRows, motion.enabled, motion.revision, motion.transitions]);
  const syncMotionRows = motion.syncRows;
  useLayoutEffect(() => { syncMotionRows(rows); }, [rows, syncMotionRows]);
  const stickyLayout = useMemo(() => projectStickyRows(displayedEntries, rows, layout, draft?.edit),
    [displayedEntries, draft?.edit, layout, rows]);
  // Virtuoso indexes its data (the projected rows, including an inline editor),
  // while focus intent is keyed by path: map a logical entry to its rendered row.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    if (!displayedEntries.length) {
      setFocusedPath(null);
      return;
    }
    if (!focusedPath || !displayedEntries.some((entry) => entry.path === focusedPath)) {
      const remapped = displayedEntries.find((entry) => entry.compactRootPath === focusedPath);
      setFocusedPath(remapped?.path ?? displayedEntries[0]!.path);
    }
  }, [displayedEntries, focusedPath]);

  useLayoutEffect(() => {
    if (!revealPath || readyCwd !== cwd || normalizedSearch) return;
    const index = rows.findIndex(({ item, exiting }) => !exiting && item.kind === "entry" && item.row.path === revealPath);
    if (index < 0) return;
    setRevealPath(null);
    setLocatedPath(revealPath);
    const intent = pendingRowFocusRef.current;
    if (intent?.path === revealPath && intent.phase === "reveal") {
      setFocusedPath(revealPath);
      requestTreeRowFocus(revealPath);
      virtuosoRef.current?.scrollToIndex({ index, align: "center" });
    }
    window.setTimeout(() => setLocatedPath((current) => current === revealPath ? null : current), 2_000);
  }, [cwd, normalizedSearch, readyCwd, requestTreeRowFocus, revealPath, rows]);

  useLayoutEffect(() => {
    const intent = pendingRowFocusRef.current;
    if (intent?.phase !== "collapse") return;
    const index = rows.findIndex(({ item, exiting }) =>
      !exiting && item.kind === "entry" && treeRowKey(item.row) === intent.path);
    const item = rows[index]?.item;
    if (item?.kind !== "entry") {
      cancelTreeRowFocus();
      return;
    }
    setFocusedPath(item.row.path);
    if (!requestTreeRowFocus(item.row.path)) {
      // Virtuoso must use the new projection. The old index can refer to a
      // sibling after the focused subtree disappears.
      virtuosoRef.current?.scrollToIndex({ index, align: "center" });
    }
  }, [cancelTreeRowFocus, requestTreeRowFocus, rows]);

  const focusTreeEntry = useCallback((index: number) => {
    const entriesList = displayedEntriesRef.current;
    const bounded = Math.max(0, Math.min(entriesList.length - 1, index));
    const entry = entriesList[bounded];
    if (!entry) return;
    setFocusedPath(entry.path);
    const renderedIndex = rowsRef.current.findIndex(({ item, exiting }) => !exiting && item.kind === "entry" && item.row.path === entry.path);
    requestTreeRowFocus(entry.path);
    virtuosoRef.current?.scrollToIndex({ index: renderedIndex >= 0 ? renderedIndex : bounded, align: "center" });
  }, [requestTreeRowFocus]);

  const handleClickRef = useRef(handleClick);
  handleClickRef.current = handleClick;
  const toggleFolderRef = useRef(toggleFolder);
  toggleFolderRef.current = toggleFolder;

  const {
    treeRef,
    handleKeyDown: handleAstryxTreeKeyDown,
    handleFocus: handleAstryxTreeFocus,
  } = useTreeFocus<HTMLDivElement>({
    isExpanded: (item) => item.dataset.treeOpen === "true",
    isCollapsed: (item) => item.dataset.treeOpen === "false",
    onToggleExpand: (id) => {
      const entry = displayedEntriesRef.current.find((item) => item.path === id);
      if (entry?.isDir) void toggleFolderRef.current(entry.compactRootPath ?? entry.path);
    },
    onActivate: (_item, id) => {
      const entry = displayedEntriesRef.current.find((item) => item.path === id);
      if (!entry) return false;
      handleClickRef.current(entry);
      return true;
    },
    onActiveChange: (id) => {
      if (!id) return;
      cancelTreeRowFocus();
      setFocusedPath(id);
      rowRefs.current.get(id)?.focus();
    },
    typeahead: true,
    hasRovingTabIndex: false,
  });

  const handleTreeContainerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof HTMLElement && event.target.closest("input, textarea, [contenteditable='true']")) {
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && event.target instanceof HTMLElement && !event.target.closest('[data-tree-item="true"]')) {
      return;
    }
    if (fullTreeMode) {
      const entriesList = displayedEntriesRef.current;
      const mounted = treeRef.current ? Array.from(treeRef.current.querySelectorAll<HTMLElement>('[role="treeitem"]')) : [];
      if (entriesList.length > mounted.length) {
        if (event.key === "Home") {
          event.preventDefault();
          focusTreeEntry(0);
          return;
        }
        if (event.key === "End") {
          event.preventDefault();
          focusTreeEntry(entriesList.length - 1);
          return;
        }
        const activeItem = event.currentTarget.ownerDocument.activeElement instanceof HTMLElement
          ? event.currentTarget.ownerDocument.activeElement.closest<HTMLElement>('[role="treeitem"]')
          : null;
        const activeId = activeItem?.dataset.treeId;
        const logicalIndex = activeId ? entriesList.findIndex((item) => item.path === activeId) : -1;
        if (logicalIndex >= 0 && mounted.length > 0) {
          if (event.key === "ArrowDown" && activeItem === mounted[mounted.length - 1] && logicalIndex < entriesList.length - 1) {
            event.preventDefault();
            focusTreeEntry(logicalIndex + 1);
            return;
          }
          if (event.key === "ArrowUp" && activeItem === mounted[0] && logicalIndex > 0) {
            event.preventDefault();
            focusTreeEntry(logicalIndex - 1);
            return;
          }
        }
      }
    }
    handleAstryxTreeKeyDown(event);
  };

  const refreshFiles = () => {
    workspaceFiles.invalidate(cwd);
    workspaceFiles.invalidateGitStatus(cwd);
    void loadFiles(undefined, false, true);
  };

  const uploadToDirectory = async (files: File[], directory: string, rejected: string[]) => {
    const controller = new AbortController();
    uploadRef.current = controller;
    setUploading(true);
    const failures = [...rejected];
    const succeeded: string[] = [];
    try {
      for (const [index, file] of files.entries()) {
        if (controller.signal.aborted) break;
        setUploadStatus(t("files.uploadProgress", { current: index + 1, total: files.length, name: file.name }));
        try {
          // File.name should be a basename; never let a synthetic drop supply a path.
          if (!file.name || /[/\\]/.test(file.name) || file.name === "." || file.name === "..") {
            throw new Error(t("files.uploadInvalidName"));
          }
          const form = new FormData();
          form.append("file", file);
          await apiRequest(`/api/files/upload?${new URLSearchParams({ cwd, path: directory ? `${directory}/${file.name}` : file.name })}`, {
            method: "POST", body: form, signal: controller.signal,
            errorFallback: t("files.uploadError"),
          });
          succeeded.push(file.name);
        } catch (error) {
          if (controller.signal.aborted) break;
          const reason = error instanceof ApiError && error.status === 409 ? t("files.uploadConflict")
            : error instanceof ApiError && error.status === 413 ? t("files.uploadTooLarge")
            : error instanceof Error ? error.message : t("files.uploadError");
          failures.push(`${file.name}: ${reason}`);
        }
      }
      // A batch refresh must not hold up the next upload or multiply queries by
      // the number of files. Invalidate even if the workspace changed mid-batch.
      if (succeeded.length) workspaceFiles.invalidate();
      if (controller.signal.aborted) return;
      if (succeeded.length) {
        if (directory) {
          openFoldersRef.current = new Set([...openFoldersRef.current, directory]);
          setOpenFolders(new Set(openFoldersRef.current));
        } else {
          const uploaded = new Set(succeeded);
          recentRootPathsRef.current = [
            ...recentRootPathsRef.current.filter((path) => !uploaded.has(path)), ...uploaded,
          ].slice(-SIDEBAR_FILE_LIMIT);
        }
        await loadFiles(controller.signal, true);
      }
      if (controller.signal.aborted) return;
      const summary = t("files.uploadResult", { succeeded: succeeded.length, failed: failures.length });
      const message = failures.length ? `${summary} ${failures.join("; ")}` : summary;
      setUploadStatus(message);
      toast(message, failures.length ? "error" : "success");
    } finally {
      if (uploadRef.current === controller) {
        uploadRef.current = null;
        setUploading(false);
        setDropTarget(null);
      }
    }
  };

  // Delegate to rows so nested icons/text never change the target or flicker.
  // Only OS file drags are intercepted; text/links and internal drags pass through.
  const handleFileDrag = (event: React.DragEvent<HTMLDivElement>, drop = false) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    const row = (event.target as Element).closest<HTMLElement>("[data-file-drop-path]");
    const directory = row ? (row.dataset.fileDropDirectory === "true" ? row.dataset.fileDropPath! : null) : "";
    event.dataTransfer.dropEffect = directory === null || uploading || !active ? "none" : "copy";
    if (!drop) {
      setDropTarget(uploading || !active ? null : { path: directory ?? row!.dataset.fileDropPath!, valid: directory !== null });
      return;
    }
    setDropTarget(null);
    if (directory === null || uploadRef.current || !active) return;
    const rejected: string[] = [];
    const files: File[] = [];
    const items = Array.from(event.dataTransfer.items ?? []).filter((item) => item.kind === "file");
    if (items.length) {
      for (const item of items) {
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) rejected.push(`${entry.name}: ${t("files.uploadFolderUnsupported")}`);
        else {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    } else files.push(...Array.from(event.dataTransfer.files));
    if (files.length || rejected.length) void uploadToDirectory(files, directory, rejected);
  };

  const rejectFileDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "none";
    setDropTarget(null);
  };

  const handleContextMenu = (e: React.MouseEvent, entry: FileListEntry) => {
    e.preventDefault();
    setContextMenu({ entry, point: { x: e.clientX, y: e.clientY } });
  };

  const copyToClipboard = async (text: string) => {
    // Close the menu before the clipboard round-trip. Closing it from the
    // continuation lets a slow (or permission-blocked) write unmount a menu the
    // user already reopened, which silently swallows the next click.
    setContextMenu(null);
    const copied = await copyTextToClipboard(text);
    toast(t(copied ? "files.copied" : "files.copyFailed"), copied ? "success" : "error");
  };

  const toggleReferenceEntry = (entry: FileListEntry) => {
    if (conversationKey == null) return;
    if (referencedPaths.has(entry.path)) {
      removeWorkspaceReference(cwd, entry.path, conversationKey);
      toast(t(entry.isDir ? "files.folderReferenceRemoved" : "files.fileReferenceRemoved", { name: entry.name }), "success");
    } else {
      addWorkspaceReference({ cwd, conversationKey, path: entry.path, name: entry.name, isDir: entry.isDir });
      toast(t(entry.isDir ? "files.folderReferenced" : "files.fileReferenced", { name: entry.name }), "success");
    }
    setContextMenu(null);
  };

  const startCreate = (kind: FileKind, entry: FileListEntry | null) => {
    setContextMenu(null);
    setSearchQuery("");
    const dir = entry ? (entry.isDir ? entry.path : parentDir(entry.path)) : "";
    // A collapsed target hides its own first child, so open it before rendering the input.
    if (entry?.isDir && !openFoldersRef.current.has(entry.path)) void toggleFolder(entry.path, false);
    updateDraft(createDraft(kind, dir, entry?.path ?? null));
  };

  const startRename = (entry: FileListEntry) => {
    setContextMenu(null);
    setSearchQuery("");
    updateDraft(renameDraft(entry));
  };

  const cancelDraft = () => updateDraft(null);

  // A renamed folder must not keep its old open key. Descendants are dropped
  // rather than remapped, so the renamed folder reads as a fresh collapsed entry.
  const forgetSubtree = (root: string) => {
    const within = (path: string) => path === root || path.startsWith(`${root}/`);
    for (const path of openFoldersRef.current) {
      if (!within(path)) continue;
      pendingFolders.current.delete(path);
      folderVersions.current.set(path, ++folderSequence.current);
      motion.stop(path);
    }
    openFoldersRef.current = new Set([...openFoldersRef.current].filter((path) => !within(path)));
    setOpenFolders(new Set(openFoldersRef.current));
    setFolderStates((prev) => new Map([...prev].filter(([path]) => !within(path))));
  };

  const commitDraft = async () => {
    const current = draftRef.current;
    if (!current || current.saving) return;
    const plan = planCommit(current);
    if (plan.kind === "cancel" || plan.kind === "unchanged") { updateDraft(null); return; }
    if (plan.kind === "invalid") { updateDraft({ ...current, error: "invalid" }); return; }
    const { mutation } = plan;
    updateDraft({ ...current, saving: true, error: null });
    try {
      if (mutation.kind === "create-file") await workspaceFiles.createFile(cwd, mutation.target);
      else if (mutation.kind === "create-folder") await workspaceFiles.mkdir(cwd, mutation.target, { exclusive: true });
      else await workspaceFiles.rename(cwd, mutation.source, mutation.target);
      updateDraft(null);
      if (mutation.kind === "rename") { forgetSubtree(mutation.source); refreshInspectorAfterRename(mutation.source, mutation.target, cwd); }
      // The root listing is capped, so pin the new path to keep it on screen.
      if (parentDir(mutation.target) === "") recentRootPathsRef.current = [...recentRootPathsRef.current.filter((path) => path !== mutation.target), mutation.target].slice(-SIDEBAR_FILE_LIMIT);
      await loadFiles();
      if (mutation.kind === "create-file") {
        toast(t("files.fileCreated", { name: baseName(mutation.target) }), "success");
        void pinnedFileInspector(mutation.target, baseName(mutation.target), undefined, cwd).then((inspector) => openInspector(inspector));
      } else if (mutation.kind === "create-folder") toast(t("files.folderCreated", { name: mutation.target }), "success");
      else toast(t("files.renamed", { name: baseName(mutation.target) }), "success");
    } catch (error) {
      const errorKind = editErrorFor(error);
      // A cancel during the request already cleared the draft; do not resurrect it.
      if (draftRef.current) updateDraft({ ...current, saving: false, error: errorKind });
      if (errorKind === "request") toast(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const revealEntry = async (entry: FileListEntry) => {
    setContextMenu(null);
    try {
      await workspaceFiles.reveal(cwd, entry.path);
    } catch (error) {
      toast(error instanceof Error ? error.message : t("files.revealError"), "error");
    }
  };

  const downloadEntry = async (entry: FileListEntry) => {
    setContextMenu(null);
    try {
      await downloadWorkspaceFile(cwd, entry.path, entry.name);
    } catch (error) {
      toast(error instanceof Error ? error.message : t("files.downloadError"), "error");
    }
  };

  const deleteEntry = async (entry: FileListEntry) => {
    setContextMenu(null);
    // Folder deletion removes the whole subtree; the confirmation names that.
    const approved = await confirm({ title: entry.isDir ? t("files.deleteFolderTitle") : t("files.deleteFileTitle"), message: entry.isDir ? t("files.deleteFolderConfirm", { name: entry.name }) : t("files.deleteConfirm", { name: entry.name }), confirmLabel: t("common.delete"), destructive: true });
    if (!approved) return;
    try {
      await workspaceFiles.remove(cwd, entry.path, { recursive: entry.isDir });
      await loadFiles();
      toast(t("files.deleted", { name: entry.name }), "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : t("files.deleteError"), "error");
    }
  };

  const renderTreeRow = (item: EditRow<TreeEntry>, exiting: boolean) => {
    if (item.kind === "editor") return draft ? (
      <InlineNameInput
        key="inline-editor"
        draft={draft}
        indent={item.indent}
        onValueChange={(value) => updateDraft({ ...draft, value, error: null })}
        onCommit={() => void commitDraft()}
        onCancel={cancelDraft}
      />
    ) : null;
    const e = item.row;
    const state = folderStates.get(e.path);
    const isLoading = state?.loading;
    const error = state?.error;
    const gitStatus = fullTreeMode ? gitStatusIndex.get(e.compactRootPath ?? e.path) ?? null : null;
    const gitLineStats = fullTreeMode ? gitStatsIndex.get(e.compactRootPath ?? e.path) ?? null : null;
    const gitStatusLabel = gitStatus ? t(gitStatusLabelKey(gitStatus)) : null;
    const isReferenced = referencedPaths.has(e.path);
    const isOpen = e.isDir && openFolders.has(e.path);
    const isActiveFile = !e.isDir && activePreviewPath === e.path;
    const fileGlyph = e.isDir ? null : iconForFile(e.name);
    return (
      <div
        key={treeRowKey(e)}
        role={exiting ? undefined : "treeitem"}
        aria-level={exiting ? undefined : e.depth + 1}
        data-tree-id={exiting ? undefined : e.path}
        data-tree-open={!exiting && e.isDir ? String(isOpen) : undefined}
        onMouseEnter={() => setHoveredPath(e.path)}
        onMouseLeave={() => setHoveredPath((current) => (current === e.path ? null : current))}
        className="group/row relative"
      >
        {!normalizedSearch && (layout.ancestors.get(e.path) ?? []).map((ancestor) => (
          <span
            key={ancestor.path}
            aria-hidden="true"
            data-active={ancestor.path === activeGroup || undefined}
            className="file-tree-guide pointer-events-none absolute inset-y-0 border-l border-border"
            style={{ left: 13 + ancestor.depth * 14 }}
          />
        ))}
        <div className="relative flex items-center">
          <button
            ref={exiting ? undefined : (node) => attachTreeRow(e.path, node)}
            onClick={() => handleClick(e)}
            onFocus={(event) => {
              setFocusedPath(e.path);
              if (!scroller) return;
              const stickyHeight = Number.parseFloat(scroller.style.scrollPaddingTop) || 0;
              const rowTop = event.currentTarget.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
              if (stickyHeight && rowTop < stickyHeight) scroller.scrollTop -= stickyHeight - rowTop;
            }}
            onContextMenu={(event) => handleContextMenu(event, e)}
            draggable
            onDragStart={(event) => writeWorkspaceReferenceDrag(event.dataTransfer, { cwd, ...(conversationKey !== undefined ? { conversationKey } : {}), path: e.path, name: e.name, isDir: e.isDir })}
            data-tree-item="true"
            data-referenced={isReferenced || undefined}
            data-file-drop-path={e.path}
            data-file-drop-directory={e.isDir}
            data-drop-state={dropTarget?.path === e.path && dropTarget.valid ? "valid" : dropTarget?.path === e.path && !dropTarget.valid ? "invalid" : undefined}
            className={cn(
              "relative flex h-8 w-full min-w-0 items-center gap-2 truncate [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:pr-12 rounded-small px-2 text-left text-ui-caption transition-[color,background-color,box-shadow] duration-fast ease-standard focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40",
              isActiveFile
                ? "bg-surface-selected font-medium text-text before:absolute before:left-0 before:h-4 before:w-[2.5px] before:rounded-r-full before:bg-accent before:content-['']"
                : "text-text/85 hover:bg-surface-hover hover:text-text",
              isReferenced && "bg-accent/10 text-accent ring-1 ring-inset ring-accent/25",
              locatedPath === e.path && "bg-accent/15 text-accent ring-2 ring-inset ring-accent/40",
              dropTarget?.path === e.path && dropTarget.valid && "bg-accent-soft/55 ring-2 ring-inset ring-accent/60",
              dropTarget?.path === e.path && !dropTarget.valid && "cursor-not-allowed bg-error/10 ring-2 ring-inset ring-error/60",
            )}
            title={e.path}
            style={{ paddingLeft: `${8 + e.depth * 14}px` }}
            aria-current={isActiveFile ? "true" : undefined}
            aria-expanded={e.isDir ? isOpen : undefined}
            tabIndex={!exiting && (focusedPath ?? displayedEntries[0]?.path) === e.path ? 0 : -1}
          >
            {e.isDir
              ? <Icon icon={ChevronRight} size="xs" className={cn("shrink-0 text-muted transition-transform duration-fast ease-standard", isOpen && "rotate-90 text-text")} />
              : <span aria-hidden="true" className="w-3 shrink-0" />}
            <Icon
              icon={e.isDir ? (isOpen ? FolderOpen : Folder) : fileGlyph!.icon}
              size="sm"
              className={cn("shrink-0 transition-colors duration-fast", e.isDir ? (isOpen ? "text-text" : "text-muted") : "text-muted")}
            />
            <span className="min-w-0 flex-1 truncate">{e.displayName ?? e.name}</span>
            {isReferenced && <span aria-hidden="true" className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-accent"><Link2 size={11} />{fullTreeMode && t("files.referenced")}</span>}
            {normalizedSearch && <span className="max-w-[55%] shrink truncate text-ui-meta text-muted">{parentDir(e.path) || t("files.workspace")}</span>}
            {gitLineStats && (gitLineStats.additions > 0 || gitLineStats.deletions > 0) ? (
              <span
                aria-label={t("files.gitLineChanges", { additions: gitLineStats.additions, deletions: gitLineStats.deletions })}
                title={t("files.gitLineChanges", { additions: gitLineStats.additions, deletions: gitLineStats.deletions })}
                className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-[11px] font-semibold leading-none tabular-nums"
              >
                {gitLineStats.additions > 0 && <span className="text-ok-text">+{gitLineStats.additions}</span>}
                {gitLineStats.deletions > 0 && <span className="text-error-text">-{gitLineStats.deletions}</span>}
              </span>
            ) : gitStatus ? (
              <span
                aria-label={t("files.gitStatus", { status: gitStatusLabel })}
                title={t("files.gitStatus", { status: gitStatusLabel })}
                className={cn(
                  "ml-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-[5px] px-1 text-[10px] font-bold leading-none tracking-[-0.01em] ring-1 ring-inset",
                  gitStatus.includes("U") || gitStatus.includes("D")
                    ? "bg-error/10 text-error-text ring-error/20"
                    : gitStatus.includes("M") || gitStatus.includes("R")
                      ? "bg-warn/10 text-warn-text ring-warn/20"
                      : gitStatus === "??"
                        ? "bg-accent/10 text-accent ring-accent/20"
                        : "bg-ok/10 text-ok-text ring-ok/20",
                )}
              >
                {gitStatusMarker(gitStatus)}
              </span>
            ) : null}
            {isLoading && <Icon icon={Loader2} size="xs" className="ml-auto shrink-0 animate-spin text-muted" />}
          </button>
          {!isLoading && !coarsePointer && hoveredPath === e.path && (
            <button
              type="button"
              aria-label={e.isDir ? t("files.referenceFolder") : t("files.referenceFile")}
              title={canReference ? t(e.isDir ? "files.referenceFolder" : "files.referenceFile") : t("files.referenceRequiresConversation")}
              disabled={!canReference}
              onClick={(ev) => { ev.stopPropagation(); toggleReferenceEntry(e); }}
              className={cn("absolute right-1 h-6 w-6 items-center justify-center rounded-small bg-surface-raised/95 text-muted shadow-sm transition-[color,background-color] duration-fast ease-standard hover:bg-surface-hover hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50 [@media(pointer:coarse)]:flex [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11", hoveredPath === e.path ? "flex" : "hidden")}
            >
              <AtSign size={12} aria-hidden="true" />
            </button>
          )}
          {!isLoading && coarsePointer && (
            <button
              type="button"
              aria-label={`${t("common.moreActions")}: ${e.name}`}
              aria-haspopup="menu"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setContextMenu({ entry: e, point: { x: rect.left, y: rect.bottom } });
              }}
              className="absolute right-0 flex h-11 w-11 items-center justify-center rounded-small bg-surface-raised text-muted hover:text-text focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <MoreHorizontal size={18} aria-hidden="true" />
            </button>
          )}
        </div>
        {error && <p className="px-2 text-ui-micro italic text-error-text" style={{ paddingLeft: `${22 + e.depth * 14}px` }}>{error}</p>}
      </div>
    );
  };

  const renderProjectedRow = ({ item, progress, exiting = false }: FileTreeRenderRow<TreeEntry>, index: number) => (
    <div
      key={item.kind === "entry" ? treeRowKey(item.row) : "inline-editor"}
      data-file-tree-row={index}
      inert={exiting}
      aria-hidden={exiting || undefined}
      className={progress ? "file-tree-motion-row" : undefined}
      style={progress ? { "--file-tree-row-progress": progress } as CSSProperties : undefined}
    >
      <div className={progress ? "min-h-0 overflow-hidden" : undefined}>{renderTreeRow(item, exiting)}</div>
    </div>
  );

  return (
    <div
      ref={rootRef}
      onPointerDownCapture={cancelTreeRowFocus}
      onDragEnter={rejectFileDrop}
      onDragOver={rejectFileDrop}
      onDrop={rejectFileDrop}
      className={cn("file-browser-container flex min-h-0 flex-col", embedded ? "h-full flex-1" : "mt-2 shrink-0")}
      style={!embedded && expanded ? { height: displayedHeight, maxHeight: "calc(100dvh - 240px)" } : undefined}
    >
      {!embedded && (expanded ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("files.resize")}
          aria-valuemin={FILE_BROWSER_MIN_HEIGHT}
          aria-valuemax={FILE_BROWSER_MAX_HEIGHT}
          aria-valuenow={displayedHeight}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            resizeStartRef.current = { pointerId: event.pointerId, y: event.clientY, height: displayedHeight };
            setResizing(true);
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            const delta = event.key === "ArrowUp" ? 16 : -16;
            setFileBrowserHeight(clampFileBrowserHeight(displayedHeight + delta, availableContainerHeight()));
          }}
          className="group relative h-2 shrink-0 cursor-row-resize touch-none"
        >
          <div className={`absolute inset-x-0 top-1/2 h-px -translate-y-1/2 transition-colors ${resizing ? "bg-accent/70" : "bg-faint group-hover:bg-accent/50"}`} />
        </div>
      ) : (
        <div className="h-px shrink-0 bg-faint" />
      ))}
      <div className="flex min-h-0 flex-1 flex-col pt-2">
        <div className={cn("flex flex-wrap items-center gap-1.5", fullTreeMode ? "mx-2 mb-2" : "px-1")}>
          {fullTreeMode ? (
            <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-input max-sm:basis-full max-sm:h-11 bg-surface-2 px-2.5 text-muted transition-[background-color,box-shadow] duration-fast ease-standard focus-within:bg-surface-raised focus-within:shadow-sm">
              <Icon icon={Search} size="sm" className="shrink-0" />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                aria-label={t("files.search")}
                placeholder={t("files.searchPlaceholder")}
                className="min-w-0 flex-1 bg-transparent text-ui-label text-text outline-none placeholder:text-muted/70 max-md:text-base"
              />
              {searchLoading ? <Icon icon={Loader2} size="xs" className="shrink-0 animate-spin" /> : searchQuery && (
                <button
                  type="button"
                  aria-label={t("files.clearSearch")}
                  title={t("files.clearSearch")}
                  onClick={() => setSearchQuery("")}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-input hover:bg-surface-hover hover:text-text"
                >
                  <Icon icon={X} size="xs" />
                </button>
              )}
            </label>
          ) : embedded ? <span className="flex-1 px-2 text-ui-caption font-medium text-muted">{t("nav.files")}</span> : <button
            type="button"
            onClick={() => { setExpanded(!expanded); if (!expanded) void loadFiles(); }}
            className="flex h-tool min-w-0 flex-1 items-center gap-1.5 px-2 text-ui-caption font-medium text-muted hover:text-text"
          >
            <Icon icon={expanded ? ChevronDown : ChevronRight} size="xs" />
            <span className="truncate">{t("nav.files")}</span>
          </button>}
          <div className="flex shrink-0 items-center">
            <button
              type="button"
              aria-label={t("files.newFile")}
              title={t("files.newFile")}
              onClick={() => startCreate("file", null)}
              className="flex h-tool w-tool shrink-0 items-center justify-center rounded-small text-muted [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-[color,background-color] duration-fast ease-standard hover:bg-surface-hover hover:text-text"
            >
              <Icon icon={FilePlus} size="xs" />
            </button>
            <button
              type="button"
              aria-label={t("files.newFolder")}
              title={t("files.newFolder")}
              onClick={() => startCreate("dir", null)}
              className="flex h-tool w-tool shrink-0 items-center justify-center rounded-small text-muted [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-[color,background-color] duration-fast ease-standard hover:bg-surface-hover hover:text-text"
            >
              <Icon icon={FolderPlus} size="xs" />
            </button>
            {fullTreeMode && gitRepository && (
              <button
                type="button"
                aria-label={t("files.changedOnly")}
                title={t("files.changedOnly")}
                aria-pressed={changedOnly}
                onClick={() => setChangedOnly((value) => !value)}
                className={cn("flex h-tool w-tool shrink-0 items-center justify-center rounded-input text-muted [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-colors hover:bg-surface-hover hover:text-text", changedOnly && "bg-surface-selected text-text")}
              >
                <Icon icon={ListFilter} size="xs" />
              </button>
            )}
            <button
              type="button"
              aria-label={t("files.refresh", { defaultValue: "Refresh files" })}
              title={t("files.refresh", { defaultValue: "Refresh files" })}
              onClick={refreshFiles}
              className="flex h-tool w-tool shrink-0 items-center justify-center rounded-small text-muted [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-[color,background-color] duration-fast ease-standard hover:bg-surface-hover hover:text-text"
            >
              <Icon icon={RefreshCw} size="xs" className={loading ? "animate-spin" : ""} />
            </button>
          </div>
        </div>
        {visible && (
          <div
            ref={treeRef}
            role="tree"
            aria-label={t("files.dropRoot")}
            aria-busy={uploading}
            onKeyDown={handleTreeContainerKeyDown}
            onFocus={handleAstryxTreeFocus}
            onDragEnter={handleFileDrag}
            onDragOver={handleFileDrag}
            onDrop={(event) => handleFileDrag(event, true)}
            onDragLeave={(event) => {
              if (!Array.from(event.dataTransfer.types).includes("Files")) return;
              if (event.relatedTarget instanceof Node) {
                if (event.currentTarget.contains(event.relatedTarget)) return;
              } else if (!event.relatedTarget) {
                // Native file drags often omit relatedTarget. Coordinates describe
                // the actual boundary, regardless of how many children were crossed.
                const rect = event.currentTarget.getBoundingClientRect();
                if (event.clientX > rect.left && event.clientX < rect.right
                  && event.clientY > rect.top && event.clientY < rect.bottom) return;
              }
              setDropTarget(null);
            }}
            className={cn("group/tree mt-1 flex min-h-0 flex-1 flex-col gap-0.5 rounded-input", dropTarget?.path === "" && dropTarget.valid && "bg-accent-soft/45 ring-2 ring-inset ring-accent/60")}
          >
            {!draft && displayedEntries.length === 0 ? (
              normalizedSearch ? (
                searchError ? (
                  <div className="px-2 py-3">
                    <ErrorState retry={retrySearch} retryLabel={t("common.retry")} busy={searchLoading}>
                      {t("files.searchError")}
                    </ErrorState>
                  </div>
                ) : (
                  <p className="px-2 py-5 text-center text-ui-meta text-muted/75">
                    {searchLoading ? t("common.loading") : t("files.noSearchResults")}
                  </p>
                )
              ) : loadError ? (
                <div className="px-2 py-3">
                  <ErrorState retry={refreshFiles} retryLabel={t("common.retry")} busy={loading}>
                    {t("files.loadError")}
                  </ErrorState>
                </div>
              ) : (
                <p className="px-2 py-5 text-center text-ui-meta text-muted/75">
                  {loading ? t("common.loading") : t("files.emptyState")}
                </p>
              )
            ) : (
              <div
                className="file-tree-scroll relative min-h-0 flex-1"
                onPointerMove={(event) => {
                  event.currentTarget.toggleAttribute("data-mouse-hover", event.pointerType === "mouse");
                }}
                onPointerEnter={(event) => {
                  event.currentTarget.toggleAttribute("data-mouse-hover", event.pointerType === "mouse");
                }}
                onPointerDown={(event) => {
                  if (event.pointerType !== "mouse") event.currentTarget.removeAttribute("data-mouse-hover");
                }}
                onPointerLeave={(event) => event.currentTarget.removeAttribute("data-mouse-hover")}
                onPointerCancel={(event) => event.currentTarget.removeAttribute("data-mouse-hover")}
              >
                {fullTreeMode ? (
                  <Virtuoso
                    ref={virtuosoRef}
                    scrollerRef={attachScroller}
                    data={rows}
                    defaultItemHeight={coarsePointer ? 44 : 32}
                    increaseViewportBy={132}
                    computeItemKey={(_index, { item }) => item.kind === "editor" ? "inline-editor" : treeRowKey(item.row)}
                    itemContent={(index, item) => renderProjectedRow(item, index)}
                  />
                ) : (
                  <div ref={attachScroller} className="h-full overflow-y-auto pr-0.5">
                    <div>{rows.map(renderProjectedRow)}</div>
                  </div>
                )}
                {!normalizedSearch && (
                  <FileTreeSticky
                    scroller={scroller}
                    rows={stickyLayout.entries}
                    ancestors={stickyLayout.ancestors}
                    starts={stickyLayout.starts}
                    ends={stickyLayout.ends}
                    coarsePointer={coarsePointer}
                    dropTarget={dropTarget}
                    onToggle={(entry) => void toggleFolder(treeRowKey(entry))}
                  />
                )}
              </div>
            )}
            <div className={cn(
              "mt-auto flex min-h-10 shrink-0 items-center justify-center rounded-input px-2.5 py-2 text-center text-ui-meta transition-[background-color,color] duration-fast ease-standard",
              dropTarget?.path === "" && dropTarget.valid
                ? "bg-accent-soft/55 text-accent"
                : dropTarget?.valid === false
                  ? "bg-error/10 text-error-text"
                  : "text-muted/65",
              dropTarget?.valid !== false && "file-browser-drop-hint",
            )}>
              {t(dropTarget?.valid === false ? "files.dropInvalid" : "files.dropRoot")}
            </div>
          </div>
        )}
        {visible && uploadStatus && <p role="status" className="max-h-24 shrink-0 overflow-y-auto break-words px-2 py-1 text-ui-meta text-muted">{uploadStatus}</p>}
      </div>

      {/* Context menu */}
      {contextMenu && <FileContextMenu onWorkbench={()=>{openInspector({variant:"workbench",cwd,path:contextMenu.entry.path,title:t("science.title"),token:randomUUID()});setContextMenu(null)}} entry={contextMenu.entry} referenced={referencedPaths.has(contextMenu.entry.path)} point={contextMenu.point} onClose={() => setContextMenu(null)} onToggleReference={canReference ? () => toggleReferenceEntry(contextMenu.entry) : undefined} onCopy={(text) => void copyToClipboard(text)} onCopyAbsolutePath={() => void copyToClipboard(absoluteWorkspacePath(cwd, contextMenu.entry.path))} onDownload={() => void downloadEntry(contextMenu.entry)} onReveal={() => void revealEntry(contextMenu.entry)} onCreateFile={() => startCreate("file", contextMenu.entry)} onCreateFolder={() => startCreate("dir", contextMenu.entry)} onRename={() => startRename(contextMenu.entry)} onDelete={() => void deleteEntry(contextMenu.entry)} />}
    </div>
  );
}
