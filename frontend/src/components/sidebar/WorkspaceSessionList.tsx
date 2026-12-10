import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { GitFork, Loader2, MoreHorizontal, Pencil, Sparkles, Trash2 } from "lucide-react";
import { DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { useTranslation } from "react-i18next";
import { blankComposerDraftKey } from "../../lib/client/session-key";
import type { SessionInfo } from "../../lib/client/types";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { regenerateSessionTitle, renameSession } from "../../lib/agent-runtime/naming";
import { normalizeSessionTitle } from "../../lib/client/pi-science-client";
import { cn, useUiStore } from "../../lib/ui";
import { useFeedback } from "../feedback/feedback-context";
import { Modal } from "../ui/Modal";
import { AnchoredDropdownMenu } from "../ui/overlays/AnchoredDropdownMenu";
import { usePointerClickSuppression } from "../ui/overlays/usePointerClickSuppression";
import { useLocalDay } from "./use-local-day";
import { closeSidebarOnNarrow } from "./workspace-navigation";
import { blocksRootAutoNavigation, deletedSessionLandingState } from "./blank-landing";
import { conversationSessionId } from "../../lib/conversation/session-route";

export function groupSessions(sessions: SessionInfo[], now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const week = new Date(today); week.setDate(today.getDate() - 7);
  const groups = ["today", "yesterday", "week", "earlier"].map(key => ({ key, sessions: [] as SessionInfo[] }));
  for (const session of sessions) {
    const raw = session.updated_at || session.created_at;
    const timestamp = raw ? new Date(raw).getTime() : NaN;
    const index = !Number.isFinite(timestamp) ? 3 : timestamp >= +today ? 0 : timestamp >= +yesterday ? 1 : timestamp >= +week ? 2 : 3;
    groups[index].sessions.push(session);
  }
  return groups.filter(group => group.sessions.length > 0);
}

export function WorkspaceSessionList({ cwd }: { cwd: string }) {
  const { t } = useTranslation();
  const { toast, confirm } = useFeedback();
  const loadedSessions = useRuntimeStore((s) => s.sessions);
  const sessions = useMemo(() => loadedSessions.filter(session => session.cwd === cwd), [loadedSessions, cwd]);
  const activeSessionId = useRuntimeStore((s) => s.cwd === cwd ? s.activeSessionId : null);
  const forkSession = useRuntimeStore((s) => s.forkSession);
  const loadSessions = useRuntimeStore((s) => s.loadSessions);
  const loadMoreSessions = useRuntimeStore((s) => s.loadMoreSessions);
  const sessionsHasMore = useRuntimeStore((s) => s.cwd === cwd && s.sessionsHasMore);
  const sessionsLoading = useRuntimeStore((s) => s.cwd === cwd && s.sessionsLoading);
  const sessionsLoaded = useRuntimeStore((s) => s.cwd === cwd && s.sessionsLoaded);
  const sessionsLoadError = useRuntimeStore((s) => s.cwd === cwd ? s.sessionsLoadError : null);
  const deleteSession = useRuntimeStore((s) => s.deleteSession);
  const working = useRuntimeStore((s) => s.cwd === cwd && s.working);
  const navigate = useNavigate();
  const location = useLocation();
  const workspaceRoot = `/workspace/${encodeURIComponent(cwd)}`;
  const isWorkspaceRoot = location.pathname === workspaceRoot;
  const currentSessionId = conversationSessionId(location.pathname);
  const live = useRef({ location, t, toast });
  live.current = { location, t, toast };
  const sessionsEmpty = sessions.length === 0;
  const [deleting, setDeleting] = useState<string | null>(null);
  const [forking, setForking] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; label: string; value: string } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [regenerating, setRegenerating] = useState<Set<string>>(new Set());
  const [settledTitle, setSettledTitle] = useState<Set<string>>(new Set());
  // A ref, not the state above: two Enter presses in one tick both see
  // `renameBusy === false` before React re-renders, and each would send a PUT.
  const renameInFlight = useRef(false);
  const settleTimer = useRef<number | null>(null);
  const [openMenu, setOpenMenu] = useState<{ sessionId: string; focusMode: "first" | "last" | "container" } | null>(null);
  const rootLoadKey = useRef<string | null>(null);
  const triggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const activeAnchorRef = useRef<HTMLButtonElement | null>(null);
  const clickSuppression = usePointerClickSuppression();
  const localDay = useLocalDay();
  const groups = useMemo(() => groupSessions(sessions, new Date(localDay)), [sessions, localDay]);
  const visibleSessions = useMemo(() => groups.flatMap((group) => group.sessions), [groups]);

  useEffect(() => () => { if (settleTimer.current !== null) window.clearTimeout(settleTimer.current); }, []);

  useEffect(() => {
    if (openMenu && !visibleSessions.some((session) => session.id === openMenu.sessionId)) {
      setOpenMenu(null);
      activeAnchorRef.current = null;
    }
  }, [openMenu, visibleSessions]);

  const closeSessionMenu = useCallback((restoreFocus: boolean) => {
    setOpenMenu((current) => {
      if (!current) return null;
      if (restoreFocus) {
        const trigger = triggerRefs.current.get(current.sessionId);
        // Defer one microtask/frame if needed only after popover hides, or focus directly when present.
        if (trigger && trigger.isConnected) {
          queueMicrotask(() => {
            if (trigger.isConnected) trigger.focus();
          });
        }
      }
      return null;
    });
  }, []);

  const toastLoadError = (error: unknown) => {
    live.current.toast(error instanceof Error ? error.message : live.current.t("sidebar.loadError"), "error");
  };

  // Root entry: read the first page once per history entry, then open the
  // first research unless the entry owns a draft/reference or a landing intent
  // keeps the blank composer open. A concurrent authoritative load can replace
  // this call's result, so a second effect below also watches the store.
  const rootAutoOpenKey = useRef<string | null>(null);
  useEffect(() => {
    if (!isWorkspaceRoot) return;
    if (rootLoadKey.current === location.key) return;
    rootLoadKey.current = location.key;
    let cancelled = false;
    void loadSessions(cwd).then((merged) => {
      if (cancelled || merged.length === 0) return;
      const current = live.current.location;
      if (rootAutoOpenKey.current === current.key) return;
      if (blocksRootAutoNavigation(current.state, cwd)) return;
      const blankKey = blankComposerDraftKey(cwd, current.key);
      const { composerDrafts } = useRuntimeStore.getState();
      const hasReferences = useUiStore.getState().workspaceReferences.some(
        (item) => item.cwd === cwd && item.conversationKey === blankKey,
      );
      if (composerDrafts[blankKey] || hasReferences) return;
      rootAutoOpenKey.current = current.key;
      navigate(`${workspaceRoot}/session/${encodeURIComponent(merged[0]!.id)}`);
    }).catch(toastLoadError);
    return () => { cancelled = true; };
  }, [cwd, isWorkspaceRoot, loadSessions, location.key, location.state, navigate, workspaceRoot]);

  // The store may receive the authoritative page from a concurrent load; open
  // it once it is ready even if this component's own request was superseded.
  useEffect(() => {
    if (!isWorkspaceRoot || !sessionsLoaded || sessionsEmpty || sessionsLoading || sessionsLoadError) return;
    if (rootAutoOpenKey.current === location.key) return;
    if (blocksRootAutoNavigation(live.current.location.state, cwd)) return;
    const blankKey = blankComposerDraftKey(cwd, location.key);
    const { composerDrafts } = useRuntimeStore.getState();
    const hasReferences = useUiStore.getState().workspaceReferences.some(
      (item) => item.cwd === cwd && item.conversationKey === blankKey,
    );
    if (composerDrafts[blankKey] || hasReferences) return;
    rootAutoOpenKey.current = location.key;
    navigate(`${workspaceRoot}/session/${encodeURIComponent(sessions[0]!.id)}`);
  }, [cwd, isWorkspaceRoot, location.key, location.state, navigate, sessions, sessionsEmpty, sessionsLoadError, sessionsLoaded, sessionsLoading, workspaceRoot]);

  // Auxiliary pages: load the first page so a direct Memory, Runs, Files, or
  // Tools entry still has research history and return targets.
  useEffect(() => {
    if (isWorkspaceRoot) return;
    if (!sessionsEmpty || sessionsLoading || sessionsLoaded || sessionsLoadError) return;
    let cancelled = false;
    void loadSessions(cwd).catch((error) => { if (!cancelled) toastLoadError(error); });
    return () => { cancelled = true; };
  }, [cwd, isWorkspaceRoot, loadSessions, location.pathname, sessionsEmpty, sessionsLoadError, sessionsLoaded, sessionsLoading]);

  const handleDelete = async (e: { stopPropagation(): void }, sessionId: string) => {
    e.stopPropagation();
    if (deleting === sessionId || forking === sessionId) return;
    setDeleting(sessionId);
    // Read freshness after the await: the user may have switched sessions
    // while the delete was in flight, and we must not kick them out of the
    // session they are now viewing.
    const wasActive = useRuntimeStore.getState().activeSessionId === sessionId;
    try {
      const session = sessions.find(item => item.id === sessionId);
      const name = session?.name === "New Session" ? t("conversation.newSession") : session?.name || sessionId.slice(0, 8);
      if (!await confirm({ title: t("sidebar.deleteSession"), message: t("files.deleteConfirm", { name }), confirmLabel: t("common.delete"), destructive: true })) return;
      // The confirmation outlives a workspace switch: FeedbackProvider sits
      // outside the router, so its dialog stays open while the route changes,
      // and deleteSession reads the store's cwd at call time rather than the
      // cwd this list belongs to. Approving after a switch would therefore send
      // this workspace's session id with the other workspace's cwd. Drop the
      // action when the workspace moved.
      if (useRuntimeStore.getState().cwd !== cwd) return;
      await deleteSession(sessionId);
      // Only the active-session delete lands on the blank workspace, and only
      // when the store agrees the session is really gone (deleteSession
      // detaches the stream and clears activeSessionId). The user could have
      // opened another session meanwhile, or switched workspaces.
      const state = useRuntimeStore.getState();
      if (wasActive && state.activeSessionId === null && state.cwd === cwd && live.current.location.pathname === `${workspaceRoot}/session/${sessionId}`) {
        navigate(workspaceRoot, { replace: true, state: deletedSessionLandingState(cwd) });
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : t("sidebar.deleteError"), "error");
    } finally {
      setDeleting(null);
    }
  };

  const handleFork = async (e: { stopPropagation(): void }, sessionId: string) => {
    e.stopPropagation();
    if (forking === sessionId || deleting === sessionId) return;
    setForking(sessionId);
    try {
      const newId = await forkSession(sessionId);
      navigate(`${workspaceRoot}/session/${newId}`);
      closeSidebarOnNarrow();
    } catch (error) {
      toast(error instanceof Error ? error.message : t("sidebar.forkError"), "error");
    } finally {
      setForking(null);
    }
  };

  const openRename = (label: string, sessionId: string) => {
    setRenaming({ id: sessionId, label, value: label });
    setRenameError("");
  };

  const handleRename = async () => {
    if (!renaming || renameInFlight.current) return;
    const normalized = normalizeSessionTitle(renaming.value);
    if (!normalized) return;
    if (normalized === renaming.label) { setRenaming(null); return; }
    renameInFlight.current = true;
    setRenameBusy(true);
    setRenameError("");
    try {
      await renameSession(cwd, renaming.id, normalized);
      setRenaming(null);
    } catch (error) {
      // Keep the dialog and the typed text so the user can retry the same value.
      setRenameError(error instanceof Error ? error.message : t("sidebar.renameError"));
    } finally {
      renameInFlight.current = false;
      setRenameBusy(false);
    }
  };

  /** Tint the title the AI just wrote so the row visibly settles, then fade
   *  back. A colour change carries no motion, so reduced motion is unaffected. */
  const showSettledTitle = (sessionId: string) => {
    setSettledTitle((current) => new Set(current).add(sessionId));
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => { setSettledTitle(new Set()); settleTimer.current = null; }, 1600);
  };

  const handleRegenerate = async (sessionId: string) => {
    if (regenerating.has(sessionId)) return;
    setRegenerating((current) => new Set(current).add(sessionId));
    try {
      const result = await regenerateSessionTitle(cwd, sessionId, "manual");
      if (result === "applied") showSettledTitle(sessionId);
      // `superseded` and `gone` are the server cancelling a request that no
      // longer applies; only a real failure is worth an error toast.
      else if (result === "failed") toast(t("sidebar.regenerateError"), "error");
    } finally {
      setRegenerating((current) => {
        const next = new Set(current);
        next.delete(sessionId);
        return next;
      });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto pr-0.5" aria-label={t("sidebar.sessionList")}>
        {groups.length === 0 && (sessionsLoadError ? (
          <div role="alert" className="px-2.5 py-6 text-center text-ui-caption text-error-text">
            <p>{t("sidebar.loadError")}</p>
            <button type="button" disabled={sessionsLoading} onClick={() => void loadSessions(cwd)} className="mt-2 min-h-8 rounded-input px-2 text-link transition-colors hover:bg-surface-hover disabled:opacity-60">{t("common.retry")}</button>
          </div>
        ) : (
          <p className="px-2.5 py-6 text-center text-ui-caption text-muted">{t("conversation.noSessions")}</p>
        ))}
        {groups.map(group => <section key={group.key} className="mb-3.5">
          <h2 className="px-2.5 pb-1.5 pt-1 text-[12px] font-medium leading-4 text-muted">{t(`sidebar.${group.key}`)}</h2>
          <div className="space-y-0.5">
          {group.sessions.map(session => {
            const isCurrent = currentSessionId === session.id;
            const isConnected = activeSessionId === session.id;
            const label = session.name === "New Session" ? t("conversation.newSession") : session.name || session.id.slice(0, 8);
            return <div key={session.id} className={cn("group relative flex min-w-0 items-center rounded-input transition-[background-color,color] duration-fast ease-standard focus-within:bg-surface-hover", isCurrent ? "bg-surface-selected text-text" : "hover:bg-surface-hover")}>
              <button type="button" title={label} aria-current={isCurrent ? "page" : undefined}
                onClick={() => { navigate(`${workspaceRoot}/session/${session.id}`); closeSidebarOnNarrow(); }}
                className={cn("flex h-9 min-w-0 flex-1 items-center gap-2.5 px-2.5 text-left text-ui-label", isCurrent ? "font-medium text-text" : "text-text/75")}>
                <span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full transition-colors", isConnected ? "bg-accent" : "bg-transparent")} />
                <span className={cn("min-w-0 flex-1 truncate transition-colors duration-300", settledTitle.has(session.id) && "text-accent")}>{label}</span>
              </button>
              {/* Outside the row button so the live region is a normal element and
                  the row's accessible name stays the title. */}
              {regenerating.has(session.id) && <span role="status" className="shrink-0 text-muted"><Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /><span className="sr-only">{t("sidebar.generatingTitle")}</span></span>}
              <button
                ref={(node) => {
                  if (node) {
                    triggerRefs.current.set(session.id, node);
                    if (openMenu?.sessionId === session.id) activeAnchorRef.current = node;
                  } else {
                    triggerRefs.current.delete(session.id);
                    if (openMenu?.sessionId === session.id && activeAnchorRef.current && !activeAnchorRef.current.isConnected) {
                      activeAnchorRef.current = null;
                    }
                  }
                }}
                type="button"
                aria-label={t("sidebar.manageSession", { name: label })}
                aria-haspopup="menu"
                aria-expanded={openMenu?.sessionId === session.id}
                disabled={deleting === session.id || forking === session.id}
                onPointerDown={(event) => {
                  if (openMenu?.sessionId === session.id) {
                    clickSuppression.arm(session.id, event.pointerId);
                  }
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  if (clickSuppression.consume(session.id)) {
                    return;
                  }
                  if (openMenu?.sessionId === session.id) {
                    closeSessionMenu(false);
                    return;
                  }
                  activeAnchorRef.current = event.currentTarget;
                  setOpenMenu({
                    sessionId: session.id,
                    focusMode: event.detail === 0 ? "first" : "container",
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    event.stopPropagation();
                    activeAnchorRef.current = event.currentTarget;
                    setOpenMenu({ sessionId: session.id, focusMode: "first" });
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    event.stopPropagation();
                    activeAnchorRef.current = event.currentTarget;
                    setOpenMenu({ sessionId: session.id, focusMode: "last" });
                  }
                }}
                className="mr-1 flex h-tool w-tool shrink-0 items-center justify-center rounded-input text-muted transition-colors hover:bg-surface-2 hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 aria-expanded:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 disabled:opacity-60"
              >
                <MoreHorizontal size={16} />
              </button>
            </div>;
          })}
          </div>
        </section>)}
        {sessionsHasMore && <button type="button" disabled={sessionsLoading} onClick={() => void loadMoreSessions().catch(error => toast(error instanceof Error ? error.message : t("sidebar.loadError"), "error"))} className="mx-2 mb-2 rounded-input px-2 py-2 text-ui-meta text-muted hover:bg-surface-hover disabled:opacity-60">{t(sessionsLoading ? "conversation.loadingSessions" : "conversation.loadMoreSessions")}</button>}
      </div>
      {openMenu && (() => {
        const activeSession = visibleSessions.find((item) => item.id === openMenu.sessionId);
        if (!activeSession) return null;
        const activeLabel = activeSession.name === "New Session" ? t("conversation.newSession") : activeSession.name || activeSession.id.slice(0, 8);
        const activeIsConnected = activeSessionId === activeSession.id;
        const isRegenerating = regenerating.has(activeSession.id);
        const regenerateDisabled = isRegenerating || (activeIsConnected && working);
        return (
          <AnchoredDropdownMenu
            key={activeSession.id}
            anchorRef={activeAnchorRef}
            focusMode={openMenu.focusMode}
            ariaLabel={t("sidebar.manageSession", { name: activeLabel })}
            placement="below"
            alignment="end"
            menuWidth={196}
            onClose={closeSessionMenu}
          >
            <DropdownMenuItem
              icon={<Pencil size={14} />}
              label={t("sidebar.renameSession")}
              onClick={(event) => {
                event.stopPropagation();
                closeSessionMenu(false);
                openRename(activeLabel, activeSession.id);
              }}
            />
            <DropdownMenuItem
              icon={isRegenerating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              label={t("sidebar.regenerateTitle")}
              isDisabled={regenerateDisabled}
              onClick={(event) => {
                event.stopPropagation();
                closeSessionMenu(false);
                void handleRegenerate(activeSession.id);
              }}
            />
            <DropdownMenuItem
              icon={<GitFork size={14} />}
              label={t("sidebar.forkSession")}
              onClick={(event) => {
                closeSessionMenu(false);
                void handleFork(event, activeSession.id);
              }}
            />
            <DropdownMenuItem
              variant="destructive"
              icon={<Trash2 size={14} />}
              label={t("sidebar.deleteSession")}
              onClick={(event) => {
                closeSessionMenu(false);
                void handleDelete(event, activeSession.id);
              }}
            />
          </AnchoredDropdownMenu>
        );
      })()}
      {renaming && <Modal title={t("sidebar.renameSession")} onClose={() => { if (!renameBusy) setRenaming(null); }} footer={<div className="flex justify-end gap-2"><button type="button" disabled={renameBusy} onClick={() => setRenaming(null)} className="min-h-9 rounded-input border border-border px-3 text-ui-caption text-text hover:bg-surface-hover disabled:opacity-40">{t("common.cancel")}</button><button type="button" disabled={renameBusy || normalizeSessionTitle(renaming.value) === ""} onClick={() => void handleRename()} className="min-h-9 rounded-input bg-accent-fill px-3 text-ui-caption font-medium text-accent-fg disabled:opacity-40">{t("common.save")}</button></div>}>
        <input autoFocus data-autofocus disabled={renameBusy} aria-label={t("sidebar.renameSession")} value={renaming.value} onChange={(event) => setRenaming({ ...renaming, value: event.target.value })} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void handleRename(); } }} className="min-h-10 w-full rounded-input border border-border bg-bg px-3 py-2 text-ui-label text-text outline-none focus:border-accent disabled:opacity-60" />
        {renameError ? <p role="alert" className="mt-2 text-ui-caption text-error-text">{renameError}</p> : <p className="mt-2 text-ui-caption text-muted">{t("sidebar.renameHint")}</p>}
      </Modal>}
    </div>
  );
}
