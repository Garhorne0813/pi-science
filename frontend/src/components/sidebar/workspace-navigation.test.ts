import { beforeEach, describe, expect, it } from "vitest";
import { blankComposerDraftKey } from "../../lib/client/session-key";
import { rememberLastConversation } from "../../lib/conversation/last-conversation";
import { forgetResearchRoute, readResearchRoute } from "../../lib/conversation/research-return";
import {
  rememberLocationAsResearch,
  resolveResearchReturnTarget,
  sessionResearchPath,
  stripRunsSearchParams,
} from "./workspace-navigation";

const cwd = "/research/alpha";
const root = `/workspace/${encodeURIComponent(cwd)}`;
const sessionPath = `${root}/session/s1`;

const location = (pathname: string, search = "", key = "entry") => ({ pathname, search, key });

beforeEach(() => {
  forgetResearchRoute(cwd);
  sessionStorage.clear();
  localStorage.clear();
});

describe("rememberLocationAsResearch", () => {
  it("stores a clean session source and keeps unrelated parameters", () => {
    rememberLocationAsResearch(cwd, location(sessionPath, "?view=runs&execution=e1&session_id=s2&focus=block-1"));
    expect(readResearchRoute(cwd)).toEqual({
      cwd,
      path: `${sessionPath}?focus=block-1`,
      sessionId: "s1",
    });
  });

  it("stores the blank research draft key", () => {
    rememberLocationAsResearch(cwd, location(`${root}/new`, "", "blank-entry"));
    expect(readResearchRoute(cwd)).toEqual({
      cwd,
      path: `${root}/new`,
      blankKey: blankComposerDraftKey(cwd, "blank-entry"),
    });
  });

  it("does not replace the source while browsing auxiliary pages", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    for (const path of [`${root}/memory`, `${root}/runs`, `${root}/files`]) {
      rememberLocationAsResearch(cwd, location(path, "?session_id=s2"));
    }
    expect(readResearchRoute(cwd)?.path).toBe(sessionPath);
  });
});

describe("resolveResearchReturnTarget", () => {
  it("returns to an explicit session and strips runs-only parameters", () => {
    expect(resolveResearchReturnTarget(cwd, { sessionId: "s2", search: "?view=runs&execution=e1&focus=block-2" }))
      .toEqual({ to: `${root}/session/s2?focus=block-2`, sessionId: "s2" });
  });

  it("restores a saved root blank research with its draft and reference scope", () => {
    rememberLocationAsResearch(cwd, location(root, "", "root-entry"));
    const key = blankComposerDraftKey(cwd, "root-entry");
    expect(readResearchRoute(cwd)).toEqual({ cwd, path: root, blankKey: key });
    expect(resolveResearchReturnTarget(cwd)).toEqual({
      to: root,
      state: {
        workspaceReferenceSource: key,
        composerDraftSource: key,
        landingIntent: { kind: "explicit-new", cwd },
      },
      blankKey: key,
    });
  });

  it("restores a saved blank research with its draft and reference scope", () => {
    rememberLocationAsResearch(cwd, location(`${root}/new`, "", "blank-entry"));
    const key = blankComposerDraftKey(cwd, "blank-entry");
    expect(resolveResearchReturnTarget(cwd)).toEqual({
      to: `${root}/new`,
      state: {
        workspaceReferenceSource: key,
        composerDraftSource: key,
        landingIntent: { kind: "explicit-new", cwd },
      },
      blankKey: key,
    });
  });

  it("prefers the saved research over the active session", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    expect(resolveResearchReturnTarget(cwd, { activeSessionId: "s2" }))
      .toEqual({ to: sessionPath, sessionId: "s1" });
  });

  it("marks a saved research whose session was deleted and falls back to the last research", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    rememberLastConversation(cwd, "last");
    const target = resolveResearchReturnTarget(cwd, {
      sessions: [{ id: "last", cwd }],
      sessionsHasMore: false,
      sessionsLoaded: true,
      sessionsLoading: false,
      sessionsLoadError: null,
      activeSessionId: null,
    });
    expect(target).toEqual({ to: `${root}/session/last`, sessionId: "last", staleSessionId: "s1" });
    // Cleanup belongs to the hook effect, not the render-time resolver.
    expect(readResearchRoute(cwd)).not.toBeNull();
  });

  it("keeps a saved research that may still be in an unloaded page", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    expect(resolveResearchReturnTarget(cwd, {
      sessions: [{ id: "last", cwd }],
      sessionsHasMore: true,
      sessionsLoaded: true,
    })).toEqual({ to: sessionPath, sessionId: "s1" });
  });

  it("does not treat an unloaded or failed session list as a deletion", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    expect(resolveResearchReturnTarget(cwd, {
      sessions: [],
      sessionsHasMore: false,
      sessionsLoaded: false,
    })).toEqual({ to: sessionPath, sessionId: "s1" });
    expect(resolveResearchReturnTarget(cwd, {
      sessions: [],
      sessionsHasMore: false,
      sessionsLoaded: true,
      sessionsLoadError: "offline",
    })).toEqual({ to: sessionPath, sessionId: "s1" });
  });

  it("falls back to the most recent remaining research when the last one is gone", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    rememberLastConversation(cwd, "deleted-last");
    const target = resolveResearchReturnTarget(cwd, {
      sessions: [
        { id: "older", cwd, updated_at: "2026-01-01T00:00:00Z" },
        { id: "newer", cwd, updated_at: "2026-02-01T00:00:00Z" },
      ],
      sessionsLoaded: true,
      sessionsHasMore: false,
    });
    expect(target).toEqual({ to: `${root}/session/newer`, sessionId: "newer", staleSessionId: "s1" });
  });

  it("opens a blank research when the deleted source was the only research", () => {
    rememberLocationAsResearch(cwd, location(sessionPath));
    expect(resolveResearchReturnTarget(cwd, {
      sessions: [],
      sessionsLoaded: true,
      sessionsHasMore: false,
    })).toEqual({
      to: `${root}/new`,
      state: { landingIntent: { kind: "explicit-new", cwd } },
      staleSessionId: "s1",
    });
  });

  it("opens a blank research when nothing can be restored", () => {
    expect(resolveResearchReturnTarget(cwd)).toEqual({
      to: `${root}/new`,
      state: { landingIntent: { kind: "explicit-new", cwd } },
    });
  });
});

describe("runs query helpers", () => {
  it("removes only runs navigation parameters", () => {
    expect(stripRunsSearchParams("?view=runs&execution=e1&session_id=s2&file=notes.md")).toBe("file=notes.md");
    expect(sessionResearchPath(cwd, "s2", "?view=runs")).toBe(`${root}/session/s2`);
  });
});
