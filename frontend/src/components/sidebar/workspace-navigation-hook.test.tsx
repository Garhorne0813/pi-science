import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { rememberLastConversation } from "../../lib/conversation/last-conversation";
import { forgetResearchRoute, readResearchRoute, rememberResearchRoute } from "../../lib/conversation/research-return";
import { useResearchReturnTarget } from "./workspace-navigation";

const cwd = "/research/hook";
const root = `/workspace/${encodeURIComponent(cwd)}`;
const sessionPath = `${root}/session/s1`;

beforeEach(() => {
  forgetResearchRoute(cwd);
  sessionStorage.clear();
  localStorage.clear();
  useRuntimeStore.setState({ cwd, sessions: [], activeSessionId: null });
});

describe("useResearchReturnTarget", () => {
  it("forgets a confirmed-deleted source outside render and returns the fallback", async () => {
    rememberResearchRoute(cwd, { cwd, path: sessionPath, sessionId: "s1" });
    rememberLastConversation(cwd, "last");
    useRuntimeStore.setState({
      sessions: [{ id: "last", cwd }],
      sessionsLoaded: true,
      sessionsHasMore: false,
      sessionsLoading: false,
      sessionsLoadError: null,
    });

    const { result } = renderHook(() => useResearchReturnTarget(cwd));
    expect(result.current).toMatchObject({ to: `${root}/session/last`, sessionId: "last" });
    await waitFor(() => expect(readResearchRoute(cwd)).toBeNull());
  });
});
