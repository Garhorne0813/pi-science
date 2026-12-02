import { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type RefObject } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FolderOpen, Plus, Loader2, MessageSquare, FolderInput, Pin, PinOff, Pencil, Trash2, Activity, Search, Grid2X2, LayoutList, ArrowRight, Clock3, X, Settings, MoreHorizontal } from "lucide-react";
import { usePopover } from "@astryxdesign/core/Popover";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { cn, useUiStore } from "../../lib/ui";
import { SettingsSelectMenu } from "../../components/settings/SettingsSelectMenu";
import { preloadSettingsContent } from "../../components/settings/settings-loading";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { useTranslation } from "react-i18next";
import { useFeedback } from "../../components/feedback/feedback-context";
import { useQuery } from "@tanstack/react-query";
import { ApiError, apiRequest } from "../../lib/client/api";
import { queryClient } from "../../lib/client/query-client";
import { timeAgo } from "../../lib/shared";
import { workspacePathLeaf } from "../../lib/workspace";
import { randomIdSuffix } from "../../lib/client/random-id";
import { Modal } from "../../components/ui/Modal";
import { usePointerClickSuppression } from "../../components/ui/overlays/usePointerClickSuppression";

interface Workspace {
  name: string;
  path: string;
  project_id: string;
  session_count: number;
  last_modified: string;
  last_activity_at?: string;
}

const workspacesKey = ["workspaces"];
const workspacesQuery = {
  queryKey: workspacesKey,
  // Pick up completed background activity scans while the workbench is visible.
  refetchInterval: 30_000,
  queryFn: ({ signal }: { signal: AbortSignal }) => apiRequest<Workspace[]>("/api/workspaces", {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  }),
};
const pinnedQuery = { queryKey: ["workspaces", "pinned"], queryFn: () => apiRequest<{ paths?: string[] }>("/api/workspaces/pinned") };

/** Every workspace write drops the whole list — the old invalidateApiCache("/api/workspaces").
 *  The prefix covers the pinned list too, exactly as the URL-prefix cache did. */
function invalidateWorkspaces() {
  void queryClient.invalidateQueries({ queryKey: workspacesKey });
}

/** Optimistic pin update so the star flips before the list refetches. */
function setPinnedPaths(paths: string[]) {
  queryClient.setQueryData(pinnedQuery.queryKey, { paths });
}

export type ProjectSort = "recent" | "name" | "sessions";

function activityAt(w: Workspace) {
  return Date.parse(w.last_activity_at ?? w.last_modified) || 0;
}

export function sortProjects<T extends Workspace>(items: T[], mode: ProjectSort): T[] {
  return [...items].sort((a, b) => {
    if (mode === "name") return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path);
    if (mode === "sessions") return b.session_count - a.session_count || activityAt(b) - activityAt(a) || a.path.localeCompare(b.path);
    return activityAt(b) - activityAt(a) || a.name.localeCompare(b.name);
  });
}

export function ProjectsPage() {
  const { t } = useTranslation();
  const openSettings = useUiStore((state) => state.openSettings);
  const settingsOpen = useUiStore((state) => state.settingsOpen);
  const { toast, confirm: confirmAction } = useFeedback();
  const [creating, setCreating] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [editingName, setEditingName] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [importingFolder, setImportingFolder] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<ProjectSort>("recent");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const dirInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const cardMenuId = useId();
  const [openCardMenu, setOpenCardMenu] = useState<{ path: string; focusMode: "first" | "last" | "container" } | null>(null);
  const cardTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeCardAnchorRef = useRef<HTMLButtonElement | null>(null);
  const cardClickSuppression = usePointerClickSuppression();

  const workspacesResult = useQuery(workspacesQuery);
  // Pinned paths stored server-side in ~/.pi-science/pinned.json — shared across browsers
  const pinnedResult = useQuery(pinnedQuery);
  const workspaces = useMemo(() => workspacesResult.data ?? [], [workspacesResult.data]);
  const pinned = useMemo(() => new Set(pinnedResult.data?.paths ?? []), [pinnedResult.data]);
  const loadWorkspaces = useCallback(async () => { await workspacesResult.refetch(); }, [workspacesResult]);

  const workspacesFailed = workspacesResult.isError;
  useEffect(() => { if (workspacesFailed) toast(t("projects.loadError"), "error"); }, [workspacesFailed, t, toast]);

  const loading = workspacesResult.isPending;

  const handleCreate = async () => {
    const name = createName.trim();
    if (!name || creating) return;
    setCreating(true);
    try {
      const created = await apiRequest<Workspace>("/api/workspaces", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
      });
      invalidateWorkspaces();
      setCreateDialogOpen(false);
      setCreateName("");
      navigate(`/workspace/${encodeURIComponent(created.path)}/new`);
    } catch {
      toast(t("projects.createError"), "error");
    }
    finally { setCreating(false); }
  };
  const openCreateDialog = () => {
    setCreateName("");
    setCreateDialogOpen(true);
  };

  const handleRename = async (oldPath: string) => {
    const newName = editValue.trim();
    // Clear editing state immediately so onBlur doesn't fire a second rename
    // when the alert dialog steals focus.
    setEditingName(null);
    setEditValue("");
    if (!newName || newName === workspacePathLeaf(oldPath)) {
      return;
    }
    try {
      await apiRequest("/api/workspaces/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: oldPath, name: newName }),
      });
      invalidateWorkspaces();
      toast(t("projects.renamed"), "success");
    } catch { toast(t("projects.renameError"), "error"); }
    await loadWorkspaces();
  };

  const handleDelete = async (path: string) => {
    const name = workspacePathLeaf(path);
    if (!await confirmAction({
      title: t("projects.deleteTitle"),
      message: t("projects.deleteConfirm", { name }),
      confirmLabel: t("common.delete"),
      destructive: true,
    })) return;
    try {
      await apiRequest("/api/workspaces/delete", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      // Also unpin if pinned (server-side)
      if (pinned.has(path)) {
        await apiRequest("/api/workspaces/unpin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path }),
        });
        setPinnedPaths([...pinned].filter((item) => item !== path));
      }
      invalidateWorkspaces();
      await loadWorkspaces();
      toast(t("projects.deleted", { name }), "success");
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        invalidateWorkspaces();
        await loadWorkspaces();
        return;
      }
      toast(t("projects.deleteError"), "error");
    }
  };

  const togglePin = async (path: string) => {
    const isPinned = pinned.has(path);
    const endpoint = isPinned ? "/api/workspaces/unpin" : "/api/workspaces/pin";
    try {
      await apiRequest(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const next = new Set(pinned);
      if (isPinned) next.delete(path); else next.add(path);
      setPinnedPaths([...next]);
      invalidateWorkspaces();
    } catch { toast(t("projects.pinError"), "error"); }
  };

  const handleOpenFolder = () => {
    const input = dirInputRef.current;
    if (input) {
      input.value = "";
      input.click();
    }
  };

  const handleFolderPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const relPath = (files[0] as any).webkitRelativePath || files[0].name;
    const folderName = relPath.split("/")[0];
    const entries = Array.from(files).map((file) => {
      const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      return {
        file,
        relativePath: relativePath.startsWith(`${folderName}/`) ? relativePath.slice(folderName.length + 1) : file.name,
      };
    });
    setImportingFolder(true);
    try {
      let workspaceName = folderName || `Imported Workspace ${randomIdSuffix(6)}`;
      let suffix = 2;
      let w: Workspace | null = null;
      while (!w) {
        try {
          w = await apiRequest<Workspace>("/api/workspaces", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: workspaceName }),
          });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
          workspaceName = `${folderName} (${suffix})`;
          suffix += 1;
        }
      }
      for (const entry of entries) {
        const form = new FormData();
        form.append("file", entry.file, entry.file.name);
        await apiRequest(`/api/files/upload?${new URLSearchParams({ cwd: w.path, path: entry.relativePath })}`, {
          method: "POST",
          body: form,
        });
      }
      invalidateWorkspaces();
      await loadWorkspaces();
      navigate(`/workspace/${encodeURIComponent(w.path)}`);
    } catch { toast(t("projects.openError"), "error"); }
    finally { setImportingFolder(false); }
  };

  const closeCardMenu = useCallback((restoreFocus: boolean) => {
    setOpenCardMenu((current) => {
      if (!current) return null;
      if (restoreFocus) {
        const trigger = cardTriggerRefs.current.get(current.path);
        if (trigger && trigger.isConnected) {
          queueMicrotask(() => {
            if (trigger.isConnected) trigger.focus();
          });
        }
      }
      return null;
    });
  }, []);

  const visibleWorkspaces = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return sortProjects(
      workspaces.filter((w) => !query || (w.name + " " + w.path).toLocaleLowerCase().includes(query)),
      sort,
    );
  }, [search, sort, workspaces]);

  useEffect(() => {
    if (openCardMenu && !visibleWorkspaces.some((w) => w.path === openCardMenu.path)) {
      setOpenCardMenu(null);
      activeCardAnchorRef.current = null;
    }
  }, [openCardMenu, visibleWorkspaces]);

  if (loading) return <div className="flex items-center justify-center h-full"><Loader2 size={24} className="animate-spin text-muted" /></div>;


  const lastWorkspace = sortProjects(workspaces, "recent")[0];
  const sessionsTotal = workspaces.reduce((sum, w) => sum + w.session_count, 0);
  const pinnedTotal = workspaces.filter(w => pinned.has(w.path)).length;
  const visible = visibleWorkspaces;
  const pinnedWs = visible.filter(w => pinned.has(w.path));
  const unpinnedWs = visible.filter(w => !pinned.has(w.path));
  const openMenuWorkspace = openCardMenu ? visible.find((w) => w.path === openCardMenu.path) ?? null : null;
  const registerCardTrigger = (path: string, node: HTMLButtonElement | null) => {
    if (node) {
      cardTriggerRefs.current.set(path, node);
      if (openCardMenu?.path === path) activeCardAnchorRef.current = node;
    } else {
      cardTriggerRefs.current.delete(path);
    }
  };
  const openMenuForCard = (path: string, focusMode: "first" | "last" | "container", anchor: HTMLButtonElement | null) => {
    activeCardAnchorRef.current = anchor ?? cardTriggerRefs.current.get(path) ?? null;
    setOpenCardMenu({ path, focusMode });
  };
  const cards = (items: Workspace[]) => (
    <div className={cn(viewMode === "grid" ? "grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" : "flex flex-col gap-2")}>
      {items.map(w => (
        <WorkspaceCard
          key={w.path}
          w={w}
          {...{ pinned, togglePin, editingName, setEditingName, editValue, setEditValue, handleRename, handleDelete, nameInputRef, navigate, timeAgo, viewMode }}
          sharedMenu={{
            menuId: cardMenuId,
            isOpen: openCardMenu?.path === w.path,
            armClickSuppression: cardClickSuppression.arm,
            consumeClickSuppression: cardClickSuppression.consume,
            registerTrigger: (node) => registerCardTrigger(w.path, node),
            onOpen: (focusMode, anchor) => openMenuForCard(w.path, focusMode, anchor),
            onClose: closeCardMenu,
          }}
        />
      ))}
    </div>
  );

  return (
    <ErrorBoundary>
      <div className="h-full overflow-y-auto bg-bg">
        <div className="mx-auto w-full max-w-[1320px] px-card pb-16 pt-6 sm:px-page lg:px-10 lg:pt-8">
          <input
            ref={dirInputRef}
            type="file"
            {...{ webkitdirectory: "", directory: "" }}
            className="hidden"
            onChange={handleFolderPicked}
            aria-label={t("projects.openFolder")}
          />

          {/* Compact single-line masthead with strong brand wordmark */}
          <nav aria-label={t("nav.projects")} className="mb-8 flex items-center justify-between gap-3 border-b border-faint pb-4">
            <div className="flex min-w-0 shrink-0 items-center gap-2.5">
              <img src="/favicon.png" alt="" className="h-8 w-8 shrink-0 rounded-input" />
              <span className="whitespace-nowrap text-[18px] font-semibold tracking-[-0.03em] text-text sm:text-[19px]">pi-science</span>
              <h1 className="sr-only">{t("nav.projects")}</h1>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <button type="button" aria-expanded={settingsOpen}
                aria-label={t("nav.settings")}
                onClick={() => { preloadSettingsContent(); openSettings(null); }}
                onPointerEnter={preloadSettingsContent} onFocus={preloadSettingsContent}
                className="inline-flex h-control w-control items-center justify-center gap-2 whitespace-nowrap rounded-input border border-border bg-surface-raised text-ui-label font-medium text-text transition-colors hover:border-strong hover:bg-surface-hover sm:w-auto sm:px-3.5">
                <Settings size={15} className="shrink-0 text-muted" />
                <span className="hidden sm:inline">{t("nav.settings")}</span>
              </button>
              <button type="button" onClick={handleOpenFolder} disabled={creating || importingFolder}
                aria-label={t("projects.openFolder")}
                className="inline-flex h-control w-control items-center justify-center gap-2 whitespace-nowrap rounded-input border border-border bg-surface-raised text-ui-label font-medium text-text transition-colors hover:border-strong hover:bg-surface-hover disabled:opacity-50 sm:w-auto sm:px-3.5">
                {importingFolder ? <Loader2 size={15} className="shrink-0 animate-spin text-muted" /> : <FolderInput size={15} className="shrink-0 text-muted" />}
                <span className="hidden sm:inline">{t("projects.openFolder")}</span>
              </button>
              <button type="button" onClick={openCreateDialog} disabled={creating || importingFolder}
                className="inline-flex h-control items-center gap-1.5 whitespace-nowrap rounded-input bg-accent-fill px-3 text-ui-caption font-semibold text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50 sm:gap-2 sm:px-4 sm:text-ui-label">
                {creating ? <Loader2 size={15} className="shrink-0 animate-spin" /> : <Plus size={15} className="shrink-0" />}
                {t("projects.newWorkspace")}
              </button>
            </div>
          </nav>

          <header className="mb-8">
            <h1 className="text-[32px] font-semibold leading-[1.15] tracking-[-0.035em] text-text sm:text-[38px]">{t("nav.projects")}</h1>
          </header>

          {workspacesFailed ? (
            <div role="alert" className="rounded-large border border-border bg-surface px-6 py-16 text-center">
              <p className="text-ui-body text-muted">{t("projects.loadError")}</p>
              <button type="button" onClick={() => void loadWorkspaces()} disabled={workspacesResult.isFetching}
                className="mt-4 inline-flex h-control items-center rounded-input bg-accent-fill px-4 text-ui-label font-medium text-accent-fg disabled:opacity-50">{t("common.refresh")}</button>
            </div>
          ) : (
          <>
          <div className="mb-10 hidden gap-4 lg:grid lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
            <section className="flex min-h-[196px] flex-col justify-between rounded-large bg-surface p-6 shadow-sm sm:p-7">
              <div>
                <h2 className="max-w-lg text-ui-title font-semibold leading-snug tracking-[-0.025em] text-text sm:text-[22px]">{t("projects.overviewTitle")}</h2>
              </div>
              <div className="mt-6 flex flex-wrap items-end gap-x-10 gap-y-4 border-t border-faint pt-5">
                <div>
                  <p className="text-2xl font-semibold tracking-[-0.03em] tabular-nums text-text">{workspaces.length}</p>
                  <p className="mt-0.5 text-ui-caption text-muted">{t("projects.totalProjects")}</p>
                </div>
                <div>
                  <p className="text-2xl font-semibold tracking-[-0.03em] tabular-nums text-text">{sessionsTotal}</p>
                  <p className="mt-0.5 text-ui-caption text-muted">{t("projects.totalSessions")}</p>
                </div>
                <div>
                  <p className="text-2xl font-semibold tracking-[-0.03em] tabular-nums text-text">{pinnedTotal}</p>
                  <p className="mt-0.5 text-ui-caption text-muted">{t("projects.pinnedProjects")}</p>
                </div>
              </div>
            </section>
            <section className="flex min-h-[196px] flex-col justify-between rounded-large border border-border bg-surface-raised p-6 shadow-card sm:p-7">
              <div className="flex items-center gap-2 text-ui-caption font-medium text-muted">
                <Clock3 size={14} className="text-accent" />
                <span>{t("projects.lastEdited")}</span>
              </div>
              {lastWorkspace ? (
                <div className="mt-5 flex flex-1 flex-col justify-between min-w-0">
                  <div className="min-w-0">
                    <h3 className="truncate text-ui-title font-semibold tracking-[-0.025em] text-text" title={lastWorkspace.name}>{lastWorkspace.name}</h3>
                    <p className="mt-1 truncate text-ui-caption text-muted" title={lastWorkspace.path}>
                      {t("projects.editedAgo", { time: timeAgo(lastWorkspace.last_activity_at ?? lastWorkspace.last_modified) })}
                    </p>
                  </div>
                  <div className="mt-5 border-t border-faint pt-4">
                    <Link to={"/workspace/" + encodeURIComponent(lastWorkspace.path)}
                      className="group/resume inline-flex items-center gap-2 text-ui-body font-semibold text-accent transition-colors hover:text-accent/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                      {t("projects.continueProject")}
                      <ArrowRight size={15} className="transition-transform duration-fast ease-standard group-hover/resume:translate-x-0.5" />
                    </Link>
                  </div>
                </div>
              ) : (
                <div className="mt-5">
                  <h3 className="text-ui-title font-semibold tracking-[-0.025em] text-text">{t("projects.startHere")}</h3>
                  <p className="mt-2 text-ui-body leading-relaxed text-muted">{t("projects.startHereDescription")}</p>
                </div>
              )}
            </section>
          </div>

          <section aria-labelledby="projects-library-title">
            <div className="mb-5 flex flex-col justify-between gap-4 border-b border-faint pb-4 lg:flex-row lg:items-end">
              <div className="flex items-baseline gap-3">
                <h2 id="projects-library-title" className="text-ui-title font-semibold tracking-[-0.025em] text-text">{t("projects.library")}</h2>
                <p className="text-ui-label tabular-nums text-muted">{t("projects.workspaceCount", { count: workspaces.length })}</p>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="relative min-w-0 sm:w-64">
                  <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
                  <input type="search" value={search} onChange={e => setSearch(e.target.value)}
                    placeholder={t("projects.searchPlaceholder")} aria-label={t("projects.searchPlaceholder")}
                    className="h-control w-full rounded-input border border-border bg-surface-raised pl-9 pr-9 text-ui-label text-text outline-none transition-[border-color,box-shadow] duration-fast ease-standard placeholder:text-muted/75 focus:border-accent focus:ring-2 focus:ring-accent/15" />
                  {search && <button type="button" onClick={() => setSearch("")} aria-label={t("projects.clearSearch")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:text-text"><X size={14} /></button>}
                </div>
                <SettingsSelectMenu
                  variant="compact"
                  align="end"
                  ariaLabel={t("projects.sortLabel")}
                  value={sort}
                  options={[
                    { value: "recent", label: t("projects.sortRecent") },
                    { value: "name", label: t("projects.sortName") },
                    { value: "sessions", label: t("projects.sortSessions") },
                  ]}
                  onSelect={(next) => setSort(next as ProjectSort)}
                  className="h-control bg-surface-2/85 hover:bg-surface-hover"
                />
                <ToggleButtonGroup
                  type="single"
                  size="sm"
                  label={t("projects.viewLabel")}
                  value={viewMode}
                  onChange={(next) => { if (next === "grid" || next === "list") setViewMode(next); }}
                >
                  <ToggleButton value="grid" label={t("projects.gridView")} icon={<Grid2X2 size={15} />} isIconOnly />
                  <ToggleButton value="list" label={t("projects.listView")} icon={<LayoutList size={15} />} isIconOnly />
                </ToggleButtonGroup>
              </div>
            </div>

            {workspaces.length === 0 ? (
              <div className="flex flex-col items-center rounded-large border border-dashed border-border bg-surface/60 px-6 py-16 text-center">
                <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-card bg-accent-soft text-accent"><FolderOpen size={22} /></div>
                <h3 className="text-ui-title font-semibold tracking-tight text-text">{t("projects.emptyTitle")}</h3>
                <p className="mt-2 max-w-[44ch] text-ui-body leading-relaxed text-muted">{t("projects.empty")}</p>
                <button type="button" onClick={openCreateDialog} disabled={creating || importingFolder} className="mt-5 inline-flex h-primary items-center gap-2 rounded-input bg-accent-fill px-4 text-ui-label font-semibold text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"><Plus size={15} />{t("projects.newWorkspace")}</button>
              </div>
            ) : visible.length === 0 ? (
              <div className="rounded-large border border-dashed border-border bg-surface/60 px-6 py-14 text-center">
                <Search size={22} className="mx-auto text-muted" />
                <h3 className="mt-3 text-ui-body font-semibold text-text">{t("projects.noResults")}</h3>
                <p className="mt-1 text-ui-label text-muted">{t("projects.noResultsDescription")}</p>
                <button type="button" onClick={() => setSearch("")} className="mt-4 text-ui-label font-semibold text-accent hover:underline">{t("projects.clearSearch")}</button>
              </div>
            ) : (
              <div className="space-y-8">
                {pinnedWs.length > 0 && (
                  <div>
                    <div className="mb-3 flex items-baseline gap-2.5">
                      <h3 className="text-ui-body font-semibold text-text">{t("projects.pinned")}</h3>
                      <span className="text-ui-caption tabular-nums text-muted">{pinnedWs.length}</span>
                    </div>
                    {cards(pinnedWs)}
                  </div>
                )}
                {unpinnedWs.length > 0 && (
                  <div>
                    <div className="mb-3 flex items-baseline gap-2.5">
                      <h3 className="text-ui-body font-semibold text-text">{t("projects.otherProjects")}</h3>
                      <span className="text-ui-caption tabular-nums text-muted">{unpinnedWs.length}</span>
                    </div>
                    {cards(unpinnedWs)}
                  </div>
                )}
              </div>
            )}
          </section>
          </>
          )}
        </div>
      </div>
      {openCardMenu && openMenuWorkspace && (
        <SharedProjectActionMenu
          key={openCardMenu.path}
          menuId={cardMenuId}
          anchorRef={activeCardAnchorRef}
          focusMode={openCardMenu.focusMode}
          ariaLabel={t("projects.manage", { name: openMenuWorkspace.name })}
          labels={{
            rename: t("projects.rename"),
            viewRuns: t("runs.viewAll"),
            delete: t("projects.deleteTitle"),
          }}
          onClose={closeCardMenu}
          onRename={(e) => {
            e.stopPropagation();
            setOpenCardMenu(null);
            setEditingName(openMenuWorkspace.path);
            setEditValue(openMenuWorkspace.name);
            setTimeout(() => nameInputRef.current?.focus(), 50);
          }}
          onViewRuns={() => {
            setOpenCardMenu(null);
            navigate("/workspace/" + encodeURIComponent(openMenuWorkspace.path) + "/runs");
          }}
          onDelete={() => {
            setOpenCardMenu(null);
            void handleDelete(openMenuWorkspace.path);
          }}
        />
      )}
      {createDialogOpen && <Modal title={t("projects.createTitle")} onClose={() => { if (!creating) setCreateDialogOpen(false); }} footer={<div className="flex justify-end gap-2"><button type="button" disabled={creating} onClick={() => setCreateDialogOpen(false)} className="min-h-9 rounded-input border border-border px-3 text-ui-caption text-text hover:bg-surface-hover disabled:opacity-40">{t("common.cancel")}</button><button type="button" disabled={creating || !createName.trim()} onClick={() => void handleCreate()} className="min-h-9 rounded-input bg-accent-fill px-3 text-ui-caption font-medium text-accent-fg disabled:opacity-40">{creating ? <Loader2 size={14} className="animate-spin" /> : t("projects.createAction")}</button></div>}>
        <label className="block text-ui-caption font-medium text-text" htmlFor="new-project-name">{t("projects.nameLabel")}</label>
        <input id="new-project-name" autoFocus data-autofocus disabled={creating} value={createName} onChange={event => setCreateName(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void handleCreate(); } }} placeholder={t("projects.namePlaceholder")} className="mt-2 min-h-10 w-full rounded-input border border-border bg-bg px-3 py-2 text-ui-label text-text outline-none focus:border-accent disabled:opacity-60" />
      </Modal>}
    </ErrorBoundary>
  );
}

/* ── Workspace Card ── */

const WORKSPACE_ICON_TONES = [
  "bg-accent-soft text-accent ring-accent/15",
  "bg-ok/10 text-ok-text ring-ok/20",
  "bg-warn/10 text-warn-text ring-warn/20",
  "bg-surface-selected text-text ring-border",
] as const;

function workspaceIconTone(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return WORKSPACE_ICON_TONES[Math.abs(hash) % WORKSPACE_ICON_TONES.length]!;
}

interface SharedCardMenuBinding {
  menuId: string;
  isOpen: boolean;
  armClickSuppression: (key: string, pointerId?: number) => void;
  consumeClickSuppression: (key: string) => boolean;
  registerTrigger: (node: HTMLButtonElement | null) => void;
  onOpen: (focusMode: "first" | "last" | "container", anchor: HTMLButtonElement | null) => void;
  onClose: (restoreFocus: boolean) => void;
}

export function WorkspaceCard({ w, pinned, togglePin, editingName, setEditingName, editValue, setEditValue, handleRename, handleDelete, nameInputRef, navigate, timeAgo, viewMode = "grid", sharedMenu }: {
  w: Workspace;
  pinned: Set<string>;
  togglePin: (path: string) => void;
  editingName: string | null;
  setEditingName: (v: string | null) => void;
  editValue: string;
  setEditValue: (v: string) => void;
  handleRename: (path: string) => Promise<void>;
  handleDelete: (path: string) => Promise<void>;
  nameInputRef: React.RefObject<HTMLInputElement | null>;
  navigate: (to: string) => void;
  timeAgo: (d: string) => string;
  viewMode?: "grid" | "list";
  sharedMenu?: SharedCardMenuBinding;
}) {
  const { t } = useTranslation();
  const isPinned = pinned.has(w.path);
  const isList = viewMode === "list";
  const localMenuId = useId();
  const [localMenuFocus, setLocalMenuFocus] = useState<"first" | "last" | "container" | null>(null);
  const localTriggerRef = useRef<HTMLButtonElement | null>(null);
  const localClickSuppression = usePointerClickSuppression();

  const isMenuOpen = sharedMenu ? sharedMenu.isOpen : localMenuFocus !== null;
  const activeMenuId = sharedMenu ? sharedMenu.menuId : localMenuId;
  const armClickSuppression = sharedMenu ? sharedMenu.armClickSuppression : localClickSuppression.arm;
  const consumeClickSuppression = sharedMenu ? sharedMenu.consumeClickSuppression : localClickSuppression.consume;

  const closeLocalMenu = useCallback((restoreFocus: boolean) => {
    setLocalMenuFocus(null);
    if (restoreFocus && localTriggerRef.current?.isConnected) {
      const trigger = localTriggerRef.current;
      queueMicrotask(() => {
        if (trigger.isConnected) trigger.focus();
      });
    }
  }, []);

  const startEdit = (e?: { stopPropagation?: () => void }) => {
    e?.stopPropagation?.();
    setLocalMenuFocus(null);
    setEditingName(w.path);
    setEditValue(w.name);
    setTimeout(() => nameInputRef.current?.focus(), 50);
  };

  return (
    <article className={cn(
      "group relative min-w-0 overflow-hidden rounded-card border border-border bg-surface-raised transition-[border-color,box-shadow,transform] duration-normal ease-standard hover:-translate-y-0.5 hover:border-accent-border hover:shadow-card focus-within:border-accent-border",
      isPinned && "border-accent/25",
      isList ? "flex flex-wrap items-center gap-4 px-4 py-3.5 sm:px-5" : "flex min-h-[188px] flex-col p-5",
    )}>
      <Link
        to={"/workspace/" + encodeURIComponent(w.path)}
        aria-label={t("projects.open", { name: w.name })}
        className="absolute inset-0 z-[1] cursor-pointer rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      >
        <span className="sr-only">{t("projects.open", { name: w.name })}</span>
      </Link>
      <div className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-input ring-1 ring-inset transition-transform duration-fast ease-standard group-hover:scale-[1.03]", workspaceIconTone(w.project_id || w.name))}>
        <FolderOpen size={19} strokeWidth={1.75} />
      </div>
      <div className={cn("min-w-0", isList ? "min-w-[110px] flex-1" : "mt-4 flex flex-1 flex-col justify-between")}>
        <div className="min-w-0">
          {editingName === w.path ? (
            <input
              ref={nameInputRef}
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
                if (e.key === "Escape") { e.preventDefault(); setEditValue(""); setEditingName(null); }
              }}
              onBlur={() => handleRename(w.path)}
              onClick={(e) => e.stopPropagation()}
              placeholder={w.name}
              aria-label={t("projects.rename")}
              className="relative z-20 w-full rounded-input border border-accent bg-surface px-2.5 py-1 text-ui-body font-semibold text-text outline-none"
            />
          ) : (
            <h4 className="truncate text-ui-body font-semibold tracking-tight text-text transition-colors group-hover:text-accent" title={w.name}>{w.name}</h4>
          )}
          <p className="mt-1 truncate text-ui-caption text-muted" title={w.path}>{w.path}</p>
        </div>
        <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-caption tabular-nums text-muted", isList ? "mt-1.5" : "mt-4 border-t border-faint pt-3")}>
          <span className="inline-flex items-center gap-1.5"><MessageSquare size={13} />{t("projects.sessionCount", { count: w.session_count })}</span>
          <span className="inline-flex items-center gap-1.5"><Clock3 size={13} />{timeAgo(w.last_activity_at ?? w.last_modified)}</span>
          {!isList && <ArrowRight size={14} aria-hidden="true" className="ml-auto text-accent opacity-0 transition-[opacity,transform] duration-fast ease-standard group-hover:translate-x-0.5 group-hover:opacity-100" />}
        </div>
      </div>
      <div className={cn("relative z-10 flex shrink-0 items-center gap-0.5", isList ? "ml-auto" : "absolute right-3 top-3")}>
        <button type="button" onClick={() => togglePin(w.path)}
          title={isPinned ? t("projects.unpin") : t("projects.pin")}
          aria-label={isPinned ? t("projects.unpin") : t("projects.pin")}
          className={cn("flex h-8 w-8 items-center justify-center rounded-small transition-colors hover:bg-surface-hover", isPinned ? "text-accent" : "text-muted hover:text-text")}>
          {isPinned ? <Pin size={14} fill="currentColor" /> : <PinOff size={14} />}
        </button>
        <button
          ref={(node) => {
            localTriggerRef.current = node;
            sharedMenu?.registerTrigger(node);
          }}
          type="button"
          aria-label={t("projects.manage", { name: w.name })}
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
          aria-controls={isMenuOpen ? activeMenuId : undefined}
          onPointerDown={(event) => {
            // Native popover="auto" light-dismisses on pointerdown before click
            // arrives; arm interaction-scoped suppression so a genuine toggle
            // click closes cleanly while drag-away or pointercancel clears itself.
            if (isMenuOpen) armClickSuppression(w.path, event.pointerId);
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (consumeClickSuppression(w.path)) {
              return;
            }
            if (isMenuOpen) {
              if (sharedMenu) sharedMenu.onClose(false);
              else closeLocalMenu(false);
              return;
            }
            const focusMode = event.detail === 0 ? "first" : "container";
            if (sharedMenu) sharedMenu.onOpen(focusMode, event.currentTarget);
            else setLocalMenuFocus(focusMode);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              event.stopPropagation();
              if (sharedMenu) sharedMenu.onOpen("first", event.currentTarget);
              else setLocalMenuFocus("first");
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              event.stopPropagation();
              if (sharedMenu) sharedMenu.onOpen("last", event.currentTarget);
              else setLocalMenuFocus("last");
            }
          }}
          className="flex h-8 w-8 items-center justify-center rounded-small text-muted transition-colors hover:bg-surface-hover hover:text-text"
        >
          <MoreHorizontal size={16} aria-hidden="true" />
        </button>
        {!sharedMenu && localMenuFocus !== null && (
          <SharedProjectActionMenu
            menuId={localMenuId}
            anchorRef={localTriggerRef}
            focusMode={localMenuFocus}
            ariaLabel={t("projects.manage", { name: w.name })}
            labels={{
              rename: t("projects.rename"),
              viewRuns: t("runs.viewAll"),
              delete: t("projects.deleteTitle"),
            }}
            onClose={closeLocalMenu}
            onRename={startEdit}
            onViewRuns={() => {
              setLocalMenuFocus(null);
              navigate("/workspace/" + encodeURIComponent(w.path) + "/runs");
            }}
            onDelete={() => {
              setLocalMenuFocus(null);
              void handleDelete(w.path);
            }}
          />
        )}
      </div>
    </article>
  );
}

const PROJECT_MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 rounded-small px-2.5 py-1.5 text-left text-ui-label text-text outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover";

function SharedProjectActionMenu({
  menuId,
  anchorRef,
  focusMode,
  ariaLabel,
  labels,
  onClose,
  onRename,
  onViewRuns,
  onDelete,
}: {
  menuId: string;
  anchorRef: RefObject<HTMLButtonElement | null>;
  focusMode: "first" | "last" | "container";
  ariaLabel: string;
  labels: { rename: string; viewRuns: string; delete: string };
  onClose: (restoreFocus: boolean) => void;
  onRename: (event: { stopPropagation(): void }) => void;
  onViewRuns: (event: { stopPropagation(): void }) => void;
  onDelete: (event: { stopPropagation(): void }) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const closedByActionRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const popover = usePopover({
    anchorRef,
    role: "none",
    hasSurface: false,
    padding: 0,
    hasAutoFocus: false,
    hasCloseButton: false,
    hasLightDismiss: true,
    hasEscapeDismiss: true,
    onHide: () => {
      if (closedByActionRef.current) return;
      const active = document.activeElement;
      const movedElsewhere =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== anchorRef.current &&
        !menuRef.current?.contains(active);
      onCloseRef.current(!movedElsewhere);
    },
  });
  const { isOpen, show } = popover;

  useEffect(() => {
    if (!isOpen) show();
  }, [isOpen, show]);

  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    if (focusMode === "first") items[0]?.focus();
    else if (focusMode === "last") items[items.length - 1]?.focus();
    else menu.focus();
  }, [focusMode, isOpen]);

  const moveFocus = (delta: number | "first" | "last") => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    if (delta === "first") { items[0].focus(); return; }
    if (delta === "last") { items[items.length - 1].focus(); return; }
    const activeIndex = document.activeElement instanceof HTMLButtonElement ? items.indexOf(document.activeElement) : -1;
    const nextIndex = activeIndex === -1
      ? (delta > 0 ? 0 : items.length - 1)
      : (activeIndex + delta + items.length) % items.length;
    items[nextIndex].focus();
  };

  const runAction = (action: (event: { stopPropagation(): void }) => void) => (event: MouseEvent<HTMLButtonElement>) => {
    closedByActionRef.current = true;
    action(event);
  };

  return popover.render(
    <div
      ref={menuRef}
      id={menuId}
      role="menu"
      aria-label={ariaLabel}
      tabIndex={-1}
      className="ui-popover z-[130] w-[160px] rounded-card p-1 text-ui-label text-text outline-none"
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          moveFocus(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveFocus(-1);
        } else if (event.key === "Home") {
          event.preventDefault();
          moveFocus("first");
        } else if (event.key === "End") {
          event.preventDefault();
          moveFocus("last");
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closedByActionRef.current = true;
          onClose(true);
        } else if (event.key === "Tab") {
          closedByActionRef.current = true;
          onClose(false);
        }
      }}
    >
      <button type="button" role="menuitem" className={PROJECT_MENU_ITEM_CLASS} onClick={runAction(onRename)}>
        <Pencil size={14} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{labels.rename}</span>
      </button>
      <button type="button" role="menuitem" className={PROJECT_MENU_ITEM_CLASS} onClick={runAction(onViewRuns)}>
        <Activity size={14} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{labels.viewRuns}</span>
      </button>
      <div role="separator" className="my-1 border-t border-faint" />
      <button type="button" role="menuitem" className={cn(PROJECT_MENU_ITEM_CLASS, "text-error-text")} onClick={runAction(onDelete)}>
        <Trash2 size={14} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{labels.delete}</span>
      </button>
    </div>,
    { placement: "below", alignment: "end", offset: 4 },
  );
}
