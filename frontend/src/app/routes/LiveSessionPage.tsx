import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode, Ref } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Braces, Loader2 } from "lucide-react";
import type { VirtuosoHandle, VirtuosoProps } from "react-virtuoso";
import { getClient, getSessionName } from "../../lib/client/pi-science-client";
import { queryClient } from "../../lib/client/query-client";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { replayPendingPrompts } from "../../lib/agent-runtime/recovery/prompt-replay";
import { useUiStore } from "../../lib/ui";
import { cn } from "../../lib/ui";
import { useRequiredWorkspaceCwd } from "../../lib/workspace";
import { memoryRequest, useMemorySettings } from "../../lib/memory";
import { agentActionTextByTurns } from "../../lib/conversation";
import { SessionExecutionButton } from "../../components/conversation/SessionExecutionButton";
import { ConversationComposer } from "../../components/conversation/ConversationComposer";
import { ConversationWelcome } from "../../components/conversation/ConversationWelcome";
import { ConversationInteractionDock } from "../../components/conversation/ConversationInteractionDock";
import { renderTurn } from "../../components/conversation/ConversationBlocks";
import { buildTurnPresentations, type TurnPresentation } from "../../lib/conversation/turn-presentation";
import { ConversationNavRail, type ConversationNavItem } from "../../components/conversation/ConversationNavRail";
import { ThinkingActivity } from "../../components/conversation/AgentActivity";
import { visibleUserMessage } from "../../lib/files";
import { useTranslation } from "react-i18next";
import { useTurnEffects } from "../../hooks/useTurnEffects";
import { useModelConfig } from "../../hooks/useModelConfig";
import { useAutoResearch } from "../../hooks/useAutoResearch";
import { useComposer } from "../../hooks/useComposer";
import { useConversationScroll } from "../../hooks/useConversationScroll";
import type { ThreadBlock } from "../../types/thread";

type ConversationVirtuosoProps = VirtuosoProps<TurnPresentation, unknown> & { ref?: Ref<VirtuosoHandle> };
const LazyVirtuoso = lazy(() => import("react-virtuoso").then(({ Virtuoso }) => ({
  default: Virtuoso as unknown as ComponentType<ConversationVirtuosoProps>,
})));
const SessionRunsPage = lazy(() => import("./RunsPage").then((m) => ({ default: m.RunsPage })));

/** Virtuoso may transiently surface a stale slot while derived conversation
 * data is rebased. Keep missing slots deterministic and non-renderable instead
 * of letting one transient item crash the entire session page. */
export function conversationTurnItemKey(index: number, turn: TurnPresentation | undefined): string {
  return turn?.id ?? `__stale-turn:${index}`;
}

export function renderConversationTurnSlot(
  turn: TurnPresentation | undefined,
  render: (turn: TurnPresentation) => ReactNode,
): ReactNode {
  return turn ? render(turn) : null;
}

export function LiveSessionPage() {
  const { t } = useTranslation();
  const { sessionId } = useParams<{ sessionId: string }>();
  const navigate = useNavigate();
  const workspaceCwd = useRequiredWorkspaceCwd();
  const [searchParams, setSearchParams] = useSearchParams();
  const showRuns = searchParams.get("view") === "runs";
  const focusedBlockId = searchParams.get("focus");
  // Field-level selectors, not a whole-store subscription: a streamed token only
  // touches `thread`/`working`, so nothing that reads the other fields re-renders.
  const status = useRuntimeStore((s) => s.status);
  const sessionStats = useRuntimeStore((s) => s.sessionStats);
  const rawThread = useRuntimeStore((s) => s.thread);
  // Defensive: transient store states (mid-recovery / mid-delete) must never
  // crash rendering with "blocks is not iterable" — normalize to a safe shape.
  const thread = Array.isArray(rawThread?.blocks)
    ? rawThread
    : { blocks: [] as ThreadBlock[], index: {} as Record<string, number>, loaded: true };
  const sessions = useRuntimeStore((s) => s.sessions);
  const working = useRuntimeStore((s) => s.working);
  const promptDeliveryNotice = useRuntimeStore((s) => s.promptDeliveryNotice);
  const turnLifecycle = useRuntimeStore((s) => s.turnLifecycle);
  const historyLoading = useRuntimeStore((s) => s.historyLoading);
  const loadOlderMessages = useRuntimeStore((s) => s.loadOlderMessages);
  const connect = useRuntimeStore((s) => s.connect);
  const disconnect = useRuntimeStore((s) => s.disconnect);
  const abort = useRuntimeStore((s) => s.abort);
  const activeSessionId = useRuntimeStore((s) => s.activeSessionId);
  const contextTokens = useRuntimeStore((s) => s.contextTokens);
  const contextWindow = useRuntimeStore((s) => s.contextWindow);
  const contextPercent = useRuntimeStore((s) => s.contextPercent);
  const compactionEnabled = useRuntimeStore((s) => s.compactionEnabled);
  const compactionThresholdPercent = useRuntimeStore((s) => s.compactionThresholdPercent);
  const pendingInteraction = useRuntimeStore((s) => s.pendingInteraction);
  const pendingQuestionnaire = useRuntimeStore((s) => s.pendingQuestionnaire);
  const respondToInteraction = useRuntimeStore((s) => s.respondToInteraction);
  const interactionPending = Boolean(pendingInteraction || pendingQuestionnaire);
  const previousInteraction = useRef({ pending: interactionPending, session: activeSessionId, cwd: workspaceCwd });
  const [reviewingProject, setReviewingProject] = useState(false);
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);
  const openInspector = useUiStore((state) => state.openInspector);
  const removeWorkspaceReference = useUiStore((state) => state.removeWorkspaceReference);

  const messageIndexQuery = useQuery({
    queryKey: ["session-message-index", workspaceCwd, sessionId ?? null],
    queryFn: () => getClient().getUserMessageIndex(sessionId!, workspaceCwd),
    enabled: Boolean(sessionId),
    staleTime: 30_000,
  }, queryClient);

  useEffect(() => {
    let cancelled = false;
    const connecting = connect(workspaceCwd, sessionId || undefined);
    // A refresh while the first prompt was still creating its session leaves
    // the text in the local ledger and the URL on the bare workspace route.
    // Replay it once the workspace has connected, then adopt the session it
    // landed in, so the page the user comes back to is their conversation
    // rather than a landing that merely carries the text.
    if (!sessionId) {
      void connecting
        .then(async () => {
          if (cancelled) return;
          const replayed = await replayPendingPrompts(workspaceCwd, useRuntimeStore.getState);
          if (cancelled || !replayed) return;
          navigate(`/workspace/${encodeURIComponent(workspaceCwd)}/session/${replayed}`, { replace: true });
        })
        .catch(() => undefined);
    }
    const workspacePrefix = `/workspace/${encodeURIComponent(workspaceCwd)}`;
    return () => {
      cancelled = true;
      // Keep the conversation stream alive while the user inspects files,
      // notebooks, runs, or project knowledge in the same workspace. A later
      // session connect will replace it, and leaving the workspace closes it.
      if (!window.location.pathname.startsWith(workspacePrefix)) disconnect();
    };
  }, [sessionId, workspaceCwd, connect, disconnect, navigate]);

  const turns = useMemo(() => buildTurnPresentations(thread.blocks, { lastTurnLifecycle: turnLifecycle, lastTurnId: thread.foldState?.activeTurnId }), [thread.blocks, thread.foldState?.activeTurnId, turnLifecycle]);
  // Copy-button eligibility computed across the WHOLE thread (not per group):
  // the final-agent decision needs the trailing tool blocks after an agent
  // block, which the turn presentations already hold. Reusing `turns` keeps a
  // streamed delta to a single pass over the thread.
  const actionTextByBlock = useMemo(() => agentActionTextByTurns(turns), [turns]);
  // Stable so memoized turns are not invalidated on every streamed token.
  const openExecution = useCallback((executionId: string) => {
    const root = `/workspace/${encodeURIComponent(workspaceCwd)}`;
    const params = new URLSearchParams({ execution: executionId });
    if (sessionId) params.set("view", "runs");
    navigate(sessionId ? `${root}/session/${encodeURIComponent(sessionId)}?${params}` : `${root}/runs?${params}`);
  }, [navigate, sessionId, workspaceCwd]);
  const conversationCodeRunner = useMemo(() => ({ cwd: workspaceCwd, sessionId: activeSessionId ?? "scratch", onOpenRun: openExecution }), [workspaceCwd, activeSessionId, openExecution]);

  const { suggestions, setSuggestions } = useTurnEffects(working, thread.blocks);

  const userNavItems = useMemo<ConversationNavItem[]>(() => {
    const loadedUsers = thread.blocks.filter((block): block is Extract<ThreadBlock, { kind: "user" }> => block.kind === "user");
    const loadedById = new Map(loadedUsers.map((block) => [block.id, block]));
    const seen = new Set<string>();
    const toItem = (id: string, text: string): ConversationNavItem => {
      const visible = visibleUserMessage(text);
      return { id, label: (visible || t("conversation.attachment")).slice(0, 120), full: text };
    };
    const indexed = (messageIndexQuery.data?.messages ?? []).map((entry) => {
      const loaded = loadedById.get(entry.id);
      seen.add(entry.id);
      return toItem(entry.id, loaded?.text ?? entry.text);
    });
    const live = loadedUsers
      .filter((block) => !seen.has(block.id))
      .map((block) => toItem(block.id, block.text));
    return [...indexed, ...live];
  }, [messageIndexQuery.data?.messages, t, thread.blocks]);

  const scroll = useConversationScroll({
    sessionId,
    workspaceCwd,
    activeSessionId,
    focusedBlockId,
    showRuns,
    working,
    blocks: thread.blocks,
    loadOlderMessages,
  });
  const { scrollRef, virtuosoRef, showScrollDown, virtualFirstItemIndex, navigationLoading, attachScroller, handleLoadOlder, handleNavSelect, scrollToBottom } = scroll;

  const model = useModelConfig(workspaceCwd, sessionId);

  // Whole-session stats: the SSE `session.stats` event keeps the store fresh
  // after every settled turn; a REST read covers refresh/mount before the
  // first turn of the current page load.
  useEffect(() => {
    if (!activeSessionId) {
      useRuntimeStore.setState({ sessionStats: null });
      return;
    }
    let cancelled = false;
    void getClient()
      .getSessionStats(activeSessionId, workspaceCwd)
      .then((stats) => { if (!cancelled) useRuntimeStore.setState({ sessionStats: stats }); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [activeSessionId, workspaceCwd]);

  const research = useAutoResearch(`${workspaceCwd}:${sessionId ?? "blank"}`);
  const composer = useComposer({
    cwd: workspaceCwd,
    conversationKey: sessionId ?? null,
    selectedModel: model.selectedModel,
    configuringModel: model.configuringModel,
    reviewingProject,
    setReviewNotice,
    research: { mode: research.mode, setMode: research.setMode },
    onSend: () => {
      // Follow-ups belong to the completed turn. Once the user continues the
      // conversation they should not linger beneath the previous answer.
      setSuggestions([]);
      scroll.startNewTurn();
    },
  });
  useEffect(() => {
    const previous = previousInteraction.current;
    previousInteraction.current = { pending: interactionPending, session: activeSessionId, cwd: workspaceCwd };
    const focused = document.activeElement;
    const canRestoreFocus = !focused || focused === document.body || !focused.isConnected || Boolean(focused.closest("[hidden], [inert], [aria-hidden='true']"));
    if (previous.pending && !interactionPending && previous.session === activeSessionId && previous.cwd === workspaceCwd && canRestoreFocus) composer.inputRef.current?.focus({ preventScroll: true });
  }, [interactionPending, activeSessionId, workspaceCwd, composer.inputRef]);
  const modelControlsDisabled = working || interactionPending || reviewingProject || model.configuringModel;
  // The reviewer already runs on every settled turn when the workspace opted in, so the manual
  // button would only duplicate it. Until the policy is known, show the manual button: it is the
  // shipped default and the only control that does something when auto review is off.
  const autoReviewOn = useMemorySettings().data?.extraction.enabled === true;

  const handleProjectReview = async () => {
    if (reviewingProject || working || interactionPending) return;
    setReviewingProject(true);
    setReviewNotice(null);
    try {
      const result = await memoryRequest<{status:string;reason?:string}>(workspaceCwd,"/extraction/run","POST",{sessionId:activeSessionId});
      setReviewNotice(result.status + (result.reason ? ": " + result.reason : ""));
    } catch (cause) {
      setReviewNotice(cause instanceof Error ? cause.message : t("conversation.reviewError"));
    } finally {
      setReviewingProject(false);
    }
  };

  // Empty new conversation: welcome copy sits directly above a vertically centered composer.
  const showWelcome = thread.blocks.length === 0 && !working && status !== "connecting" && !interactionPending;
  const activeSession = sessions.find((session) => session.id === activeSessionId);
  // A paged history can be loaded without its user messages. `thread.loaded`
  // only means that a page arrived; it does not mean this is a new session.
  const isNewSession = !activeSessionId || (thread.blocks.length === 0 && (!activeSession || activeSession.name === "New Session"));
  const title = isNewSession
    ? t("conversation.newSession")
    : getSessionName(workspaceCwd, activeSessionId) || activeSession?.name || activeSessionId.slice(0, 8);

  const suggestionAnchorBlockId = (() => {
    if (suggestions.length === 0) return null;
    const agentIndex = thread.blocks.findLastIndex((block) => block.kind === "agent");
    if (agentIndex < 0) return null;
    const agent = thread.blocks[agentIndex];
    const followingBlock = thread.blocks[agentIndex + 1];
    // turn.artifacts is folded immediately after the final assistant message.
    // Anchor follow-ups to that block when present so generated-file cards
    // appear before the suggestions; otherwise keep them under the message.
    if (followingBlock?.kind === "artifact-summary") return followingBlock.id;
    return agent?.id ?? null;
  })();
  const showSuggestions = suggestions.length > 0
    && !working
    && !composer.input.trim();

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      {!showRuns && <header className="relative flex h-11 shrink-0 items-center justify-between gap-2 border-b border-faint bg-bg/95 px-6 pr-24 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={cn("h-2 w-2 shrink-0 rounded-full transition-colors duration-normal",
            working ? "bg-accent" : status === "ready" ? "bg-ok" : status === "connecting" ? "bg-warn" : status === "error" ? "bg-error" : "bg-muted"
          )} title={status} />
          <h1 className="min-w-0 truncate text-ui-label font-semibold tracking-[-0.01em] text-text">{title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {sessionId && activeSessionId === sessionId && (
            <button type="button" aria-label={t("notebook.openSessionKernel")} title={t("notebook.openSessionKernel")}
              onClick={() => openInspector({ variant: "notebook-panel" })}
              className="flex h-7 w-7 items-center justify-center rounded-full text-muted hover:bg-surface-2 hover:text-text">
              <Braces size={14} aria-hidden="true" />
            </button>
          )}
          <SessionExecutionButton cwd={workspaceCwd} sessionId={sessionId} onOpen={() => setSearchParams({ view: "runs" })} />
        </div>
        {working && <div aria-hidden="true" className="stream-header-bar" />}
      </header>}

      {showRuns ? (
        <Suspense fallback={<div className="flex min-h-0 flex-1 items-center justify-center"><Loader2 size={18} className="animate-spin text-muted" /></div>}>
          <SessionRunsPage sessionId={sessionId} />
        </Suspense>
      ) : (
      <>
      {/* In an empty conversation the regions above and below the composer
          grow equally. The greeting sits at the bottom of the upper region. */}
      <div className={cn("relative flex min-h-0 flex-1 flex-col", showWelcome && "welcome-aura")}>
        {/* Thread */}
        <div className={cn("flex-1 overflow-hidden [overflow-anchor:none]", showWelcome ? "flex min-h-min flex-col justify-end" : "min-h-0")}>
          <div className={cn(
            thread.blocks.length > 0
              ? "h-full w-full"
              : cn(
                "mx-auto flex w-full max-w-[calc(var(--conversation-content-width)+4rem)] flex-col px-8",
                showWelcome ? "pb-5" : "gap-4 py-6",
              ),
          )}>
            {thread.blocks.length === 0 && !working && status === "connecting" && activeSessionId && (
              <div className="flex items-center gap-2 py-4 text-sm text-muted">
                <Loader2 size={14} className="animate-spin text-accent" />
                {t("conversation.loading")}
              </div>
            )}
            {showWelcome && <ConversationWelcome />}
            {thread.blocks.length > 0 ? (
              <Suspense fallback={<div ref={attachScroller} className="h-full overflow-y-auto" />}>
                <LazyVirtuoso
                  key={`${workspaceCwd}:${activeSessionId ?? "new"}`}
                  ref={virtuosoRef}
                  scrollerRef={attachScroller}
                  followOutput={scroll.followOutput}
                  totalListHeightChanged={scroll.handleListHeightChanged}
                  firstItemIndex={virtualFirstItemIndex}
                  data={turns}
                  computeItemKey={conversationTurnItemKey}
                  initialItemCount={Math.min(turns.length, 20)}
                  startReached={() => void handleLoadOlder()}
                  increaseViewportBy={{ top: 600, bottom: 800 }}
                  components={{
                    Header: () => (
                      <div className="mx-auto flex w-full max-w-[calc(var(--conversation-content-width)+4rem)] flex-col gap-4 px-8 pb-2 pt-6">
                        {(historyLoading || navigationLoading) && (
                          <div className="flex items-center gap-2 text-xs text-muted" role="status">
                            <Loader2 size={13} className="animate-spin text-accent" />
                            {navigationLoading ? t("conversation.locatingMessage") : t("conversation.loadingEarlier")}
                          </div>
                        )}
                      </div>
                    ),
                  }}
                  itemContent={(_index, turn) => renderConversationTurnSlot(turn, (safeTurn) => (
                    <div className="mx-auto w-full max-w-[calc(var(--conversation-content-width)+4rem)] px-8 pb-3">
                      {renderTurn(safeTurn, conversationCodeRunner, actionTextByBlock)}
                      {showSuggestions && safeTurn.blocks.some((block) => block.id === suggestionAnchorBlockId) && (
                        <div className="mt-3 flex flex-wrap gap-2" aria-label={t("conversation.suggestions")}>
                          {suggestions.map((suggestion) => (
                            <button
                              key={suggestion}
                              type="button"
                              disabled={!model.selectedModel || reviewingProject}
                              onClick={() => {
                                // Fill the composer instead of sending immediately so
                                // the user can edit the suggested follow-up first.
                                setSuggestions([]);
                                composer.setInput(suggestion);
                                composer.inputRef.current?.focus();
                              }}
                              className="min-h-9 rounded-card border border-border bg-surface-raised px-3.5 py-1.5 text-left text-ui-caption text-muted shadow-sm transition-[color,border-color,background-color] duration-fast ease-standard hover:border-accent-border hover:bg-surface hover:text-text disabled:opacity-50"
                            >
                              {suggestion}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                />
              </Suspense>
            ) : (
              <>
                {working && !pendingInteraction && <ThinkingActivity className="py-4" />}
              </>
            )}
          </div>
        </div>

        {/* Compact conversation minimap: hover a line to preview, click to jump. */}
        {userNavItems.length >= 1 && (
          <ConversationNavRail items={userNavItems} rootRef={scrollRef} onSelect={handleNavSelect} />
        )}

        <div className="shrink-0">
          <ConversationInteractionDock
            key={JSON.stringify([workspaceCwd, activeSessionId, pendingInteraction?.requestId, pendingInteraction?.toolCallId])}
            interaction={pendingInteraction}
            questionnaire={pendingQuestionnaire}
            onRespond={respondToInteraction}
          />
          <div hidden={interactionPending}>
            <ConversationComposer
              workspaceCwd={workspaceCwd}
              status={status}
              activeSessionId={activeSessionId}
              sessionStats={sessionStats}
              contextTokens={contextTokens}
              contextWindow={contextWindow}
              contextPercent={contextPercent}
              compactionEnabled={compactionEnabled}
              compactionThresholdPercent={compactionThresholdPercent}
              working={working}
              promptDeliveryNotice={promptDeliveryNotice}
              interactionPending={interactionPending}
              reviewingProject={reviewingProject}
              reviewNotice={reviewNotice}
              autoReviewOn={autoReviewOn}
              modelControlsDisabled={modelControlsDisabled}
              showWelcome={showWelcome}
              showScrollDown={showScrollDown}
              composer={composer}
              model={model}
              research={research}
              onScrollToBottom={scrollToBottom}
              onReview={() => void handleProjectReview()}
              onAbort={abort}
              onRemoveWorkspaceReference={removeWorkspaceReference}
            />
          </div>
        </div>

        {showWelcome && <div className="flex-1" aria-hidden />}
      </div>
      </>
      )}
    </div>
  );
}
