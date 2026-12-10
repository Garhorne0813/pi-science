import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useUiStore } from "../../lib/ui";
import { isNarrowViewport } from "../../lib/ui/viewport";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { blankComposerDraftKey } from "../../lib/client/session-key";
import { conversationSessionId } from "../../lib/conversation/session-route";
import { forgetLastConversation, readLastConversation } from "../../lib/conversation/last-conversation";
import { forgetResearchRoute, readResearchRoute, rememberResearchRoute } from "../../lib/conversation/research-return";

/** State used to restore a blank research entry and its references when an
 *  auxiliary page returns. */
export type ResearchNavigationState = {
  workspaceReferenceSource?: string;
  composerDraftSource?: string;
  landingIntent?: { kind: "explicit-new" | "active-session-deleted"; cwd: string };
};

export interface ResearchReturnTarget {
  to: string;
  state?: ResearchNavigationState;
  sessionId?: string;
  blankKey?: string;
}

export function closeSidebarOnNarrow() {
  if (isNarrowViewport()) useUiStore.getState().setContextPanelCollapsed(true);
}

// All entry points share the lazy-create landing contract.
export function useNewWorkspaceConversation(cwd: string | null) {
  const navigate = useNavigate();
  const location = useLocation();
  return (options?: { draft?: string }) => {
    if (!cwd) return;
    const root = `/workspace/${encodeURIComponent(cwd)}`;
    const next = `${root}/new`;
    navigate(next, { replace: location.pathname === next, state: options?.draft !== undefined ? { initialDraft: options.draft } : undefined });
    closeSidebarOnNarrow();
  };
}

/** Capture a research route as this workspace's source. Auxiliary pages never
 *  replace the source, so switching between them keeps the original research. */
export function rememberLocationAsResearch(cwd: string, location: { pathname: string; search: string; key: string }) {
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  const sessionId = conversationSessionId(location.pathname);
  if (sessionId) {
    // A session-scoped runs view is still navigation chrome around the
    // research; keep the source clean so a later return lands on the research.
    rememberResearchRoute(cwd, { cwd, path: sessionResearchPath(cwd, sessionId, location.search), sessionId });
    return;
  }
  if (location.pathname === root || location.pathname === `${root}/new`) {
    rememberResearchRoute(cwd, { cwd, path: location.pathname, blankKey: blankComposerDraftKey(cwd, location.key) });
    return;
  }
}

export function useRememberResearchRoute(cwd: string) {
  const location = useLocation();
  useEffect(() => {
    rememberLocationAsResearch(cwd, location);
  }, [cwd, location]);
}

/** Remove runs-only query parameters while preserving the source session and
 *  unrelated parameters. */
export function stripRunsSearchParams(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of ["view", "execution", "session_id"]) params.delete(key);
  return params.toString();
}

export function sessionResearchPath(cwd: string, sessionId: string, search = ""): string {
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  const cleaned = stripRunsSearchParams(search);
  return `${root}/session/${encodeURIComponent(sessionId)}${cleaned ? `?${cleaned}` : ""}`;
}

export function resolveResearchReturnTarget(
  cwd: string,
  options: {
    sessionId?: string;
    search?: string;
    activeSessionId?: string | null;
    sessions?: Array<{ id: string; cwd: string }>;
    sessionsHasMore?: boolean;
  } = {},
): ResearchReturnTarget {
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  if (options.sessionId) {
    return { to: sessionResearchPath(cwd, options.sessionId, options.search), sessionId: options.sessionId };
  }

  const saved = readResearchRoute(cwd);
  if (saved) {
    const known = (options.sessions ?? []).filter((session) => session.cwd === cwd);
    const savedDeleted = Boolean(saved.sessionId)
      && known.length > 0
      && !known.some((session) => session.id === saved.sessionId)
      && !options.sessionsHasMore;
    if (savedDeleted) {
      forgetResearchRoute(cwd, saved.sessionId);
      forgetLastConversation(cwd, saved.sessionId!);
    } else if (saved.blankKey) {
      return {
        to: saved.path,
        state: {
          workspaceReferenceSource: saved.blankKey,
          composerDraftSource: saved.blankKey,
          // A saved root blank must block the root auto-navigation long enough
          // for the composer to adopt the draft and references.
          landingIntent: { kind: "explicit-new", cwd },
        },
        blankKey: saved.blankKey,
      };
    } else if (saved.sessionId) {
      return { to: saved.path, sessionId: saved.sessionId };
    }
  }

  const fallbackSessionId = options.activeSessionId || readLastConversation(cwd);
  if (fallbackSessionId) return { to: sessionResearchPath(cwd, fallbackSessionId), sessionId: fallbackSessionId };
  return { to: `${root}/new`, state: { landingIntent: { kind: "explicit-new", cwd } } };
}

export function useResearchReturnTarget(
  cwd: string | null,
  overrides?: { sessionId?: string; search?: string },
): ResearchReturnTarget {
  const sessions = useRuntimeStore((state) => state.sessions);
  const activeSessionId = useRuntimeStore((state) => cwd !== null && state.cwd === cwd ? state.activeSessionId : null);
  const sessionsHasMore = useRuntimeStore((state) => cwd !== null && state.cwd === cwd && state.sessionsHasMore);
  const sessionId = overrides?.sessionId;
  const search = overrides?.search;
  return cwd
    ? resolveResearchReturnTarget(cwd, { sessionId, search, activeSessionId, sessions, sessionsHasMore })
    : { to: "/" };
}
