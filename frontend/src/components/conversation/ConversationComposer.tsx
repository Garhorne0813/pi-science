import { getClient } from "../../lib/client/pi-science-client";
import { previewUrl } from "../../lib/files";
import { McpDiagnosticsNotice } from "./McpDiagnosticsNotice";
import { ApprovalModeMenu } from "./ApprovalModeMenu";
import { ComposerNotice } from "./ComposerNotice";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { ArrowUp, File, FolderOpen, ListChecks, Plus, Square, X } from "lucide-react";
import type { QueuedMessage, SessionStats } from "../../lib/client/pi-science-client";
import type { useComposer } from "../../hooks/useComposer";
import type { useModelConfig } from "../../hooks/useModelConfig";
import type { useAutoResearch } from "../../hooks/useAutoResearch";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { DELIVERY_RECOVERY_CHANGED, dismissSteerRequest, findLocalPromptRequest, pendingSteerRequests, promptContentDigest, removeLocalPromptRequest } from "../../lib/client/prompt-request-cache";
import { ConversationStatsLine } from "./ConversationStatsLine";
import { MessageQuoteCard } from "./MessageQuoteCard";
import { MentionComposer } from "./MentionComposer";
import { QueuedMessagesPanel } from "./QueuedMessagesPanel";
import { ModelControlMenu } from "./ModelControlMenu";
import { useFeedback } from "../feedback/feedback-context";
import { useMessageQuoteStore } from "../../lib/conversation/message-quote";
import { composeQuotedPrompt } from "../../lib/conversation/quoted-message";
import { insertComposerText } from "../../lib/conversation/composer-document";
import { cn, useUiStore } from "../../lib/ui";


/** Stable empty list: a fresh array in a store selector re-renders forever. */
const NO_QUEUED_MESSAGES: QueuedMessage[] = [];

const ComposerTodo = lazy(() => import("../todo/ComposerTodo").then((module) => ({ default: module.ComposerTodo })));
const LazyComposerDictationControl = lazy(() =>
  import("./ComposerDictationControl").then((module) => ({ default: module.ComposerDictationControl })),
);

type ComposerState = ReturnType<typeof useComposer>;
type ModelState = ReturnType<typeof useModelConfig>;
type ResearchState = ReturnType<typeof useAutoResearch>;

export interface ConversationComposerProps {
  workspaceCwd: string;
  status: string;
  activeSessionId: string | null;
  sessionStats: SessionStats | null;
  contextTokens: number | null;
  contextWindow: number | null;
  contextPercent: number | null;
  compactionEnabled: boolean;
  compactionThresholdPercent: number | null;
  working: boolean;
  promptDeliveryNotice: "pending" | "indeterminate" | "storage_unavailable" | null;
  interactionPending: boolean;
  modelControlsDisabled: boolean;
  showWelcome: boolean;
  composer: ComposerState;
  model: ModelState;
  research: ResearchState;
  onAbort: () => Promise<unknown>;
  onRemoveWorkspaceReference: (cwd: string, path: string, conversationKey?: string | null) => void;
}

/** The composer seat is kept separate from the route so streamed transcript
 * updates do not make the page's orchestration code own every control detail. */
export function ConversationComposer({ workspaceCwd, status, activeSessionId, sessionStats, contextTokens, contextWindow, contextPercent, compactionEnabled, compactionThresholdPercent, working, promptDeliveryNotice, interactionPending, modelControlsDisabled, showWelcome, composer, model, research, onAbort, onRemoveWorkspaceReference }: ConversationComposerProps) {
  const { i18n, t } = useTranslation();
  const mobile = useMediaQuery("(max-width: 767px)", false);
  const supportsSpeechRecognition = typeof window !== "undefined" && ("SpeechRecognition" in window || "webkitSpeechRecognition" in window);
  const { key: locationKey } = useLocation();
  const { sessionId: routeSessionId } = useParams();
  const dictationDraftKey = JSON.stringify(
    routeSessionId === undefined ? ["blank", locationKey] : ["session", routeSessionId],
  );
  const { toast } = useFeedback();
  const openSettings = useUiStore((s) => s.openSettings);
  const [approvalNoticeTarget, setApprovalNoticeTarget] = useState<HTMLDivElement | null>(null);
  const { input, setInput, files, setFiles, workspaceReferences } = composer;
  const mcpDiagnostics = useRuntimeStore((state) => state.cwd === workspaceCwd && state.activeSessionId === activeSessionId ? state.mcpDiagnostics : undefined);
  const sendPrompt = useRuntimeStore((state) => state.sendPrompt);
  const promptRequestToDismiss = useRuntimeStore((state) =>
    state.cwd === workspaceCwd && state.activeSessionId === activeSessionId ? state.promptRequestToDismiss : null);
  const dismissPromptRequest = useRuntimeStore((state) => state.dismissPromptRequest);
  const [dismissingPrompt, setDismissingPrompt] = useState(false);
  const endPromptWait = async () => {
    if (!activeSessionId || !promptRequestToDismiss || dismissingPrompt) return;
    setDismissingPrompt(true);
    try {
      const status = await dismissPromptRequest(promptRequestToDismiss);
      if (status?.dismissed_at && status.status !== "persisted") toast(t("conversation.promptDelivery.waitEnded"), "info");
    } catch {
      toast(t("conversation.promptDelivery.endWaitFailed"), "error");
    } finally {
      setDismissingPrompt(false);
    }
  };
  const [composing, setComposing] = useState(false);
  const quote = composer.quote;
  const clearQuote = useMessageQuoteStore((state) => state.clearQuote);
  // The retry lookup matches the request the server recorded, which carried the
  // quote too. A draft-only digest would miss it after a failed send.
  const draftText = input.trim();
  const planCommand = /^\/plan(?:\s|$)/;
  const planRequested = composer.reviewPlan || planCommand.test(draftText);
  const body = draftText.replace(planCommand, "").trimStart();
  const quotedDraft = quote ? composeQuotedPrompt(quote, body) : body;
  const composedDraft = planRequested ? `/plan\n${quotedDraft}` : quotedDraft;
  const retryRequest = activeSessionId && composedDraft
    ? findLocalPromptRequest(workspaceCwd, activeSessionId, promptContentDigest(composedDraft))
    : null;
  const [steerRecoveries, setSteerRecoveries] = useState<ReturnType<typeof pendingSteerRequests>>([]);
  const [retryableSteers, setRetryableSteers] = useState<string[]>([]);
  const [checkingSteer, setCheckingSteer] = useState<string | null>(null);
  useEffect(() => {
    const refresh = () => setSteerRecoveries(activeSessionId ? pendingSteerRequests(workspaceCwd, activeSessionId) : []);
    setRetryableSteers([]);
    setCheckingSteer(null);
    refresh();
    window.addEventListener(DELIVERY_RECOVERY_CHANGED, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(DELIVERY_RECOVERY_CHANGED, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [workspaceCwd, activeSessionId]);

  const checkSteer = async (id: string) => {
    if (!activeSessionId) return;
    const inCurrentSession = () => {
      const current = useRuntimeStore.getState();
      return current.cwd === workspaceCwd && current.activeSessionId === activeSessionId;
    };
    setCheckingSteer(id);
    try {
      const status = await getClient().getSteerStatus(activeSessionId, id, workspaceCwd);
      if (status === "accepted" || status === "rejected") {
        removeLocalPromptRequest(id);
        window.dispatchEvent(new Event(DELIVERY_RECOVERY_CHANGED));
      }
      if (!inCurrentSession()) return;
      if (status === "retryable") setRetryableSteers((ids) => [...new Set([...ids, id])]);
      toast(t(status === "accepted" ? "conversation.steerRecoveryAccepted"
        : status === "rejected" ? "conversation.steerRecoveryRejected"
          : status === "retryable" ? "conversation.steerRecoveryRetryable" : "conversation.steerRecoveryPending"), "info");
    } catch (error) {
      if (!inCurrentSession()) return;
      if ((error as { status?: number }).status === 404) {
        setRetryableSteers((ids) => [...new Set([...ids, id])]);
        toast(t("conversation.steerRecoveryRetryable"), "info");
      } else {
        toast(t("conversation.steerRecoveryPending"), "error");
      }
    } finally {
      if (inCurrentSession()) setCheckingSteer(null);
    }
  };
  const regionPath = workspaceReferences.at(-1)?.imageRegion ? workspaceReferences.at(-1)?.path : undefined;
  useEffect(() => {
    if (regionPath) composer.inputRef.current?.focus();
  }, [regionPath, composer.inputRef]);
  const canSend = Boolean(input.trim() || files.length > 0 || workspaceReferences.length > 0 || quote);
  const queuedMessages = useRuntimeStore((state) => (state.queueSessionId === activeSessionId ? state.queuedMessages : NO_QUEUED_MESSAGES));
  const queuePaused = useRuntimeStore((state) => (state.queueSessionId === activeSessionId ? state.queuePaused : false));
  const loadQueue = useRuntimeStore((state) => state.loadQueue);
  const resumeQueue = useRuntimeStore((state) => state.resumeQueue);
  const cancelQueuedMessage = useRuntimeStore((state) => state.cancelQueuedMessage);
  const dispatchQueuedMessage = useRuntimeStore((state) => state.dispatchQueuedMessage);
  const retryQueuedMessage = useRuntimeStore((state) => state.retryQueuedMessage);
  const hasUnconfirmedQueueEntries = queuedMessages.some((entry) => entry.status === "indeterminate" && !entry.dismissed_at);
  const pendingQueueCount = queuedMessages.filter((entry) => entry.status === "queued" || entry.status === "dispatching").length;

  useEffect(() => {
    if (!activeSessionId) return;
    void loadQueue();
  }, [activeSessionId, working, loadQueue]);

  useEffect(() => {
    // The server dispatches queued messages on its own clock, so the list is
    // authoritative and has to be re-read while something can still move.
    // Delivery reconciliation can finish while the queue is paused.
    if (!activeSessionId || (!hasUnconfirmedQueueEntries && (pendingQueueCount === 0 || queuePaused))) return;
    const timer = setInterval(() => { void loadQueue(); }, 3000);
    return () => clearInterval(timer);
  }, [activeSessionId, hasUnconfirmedQueueEntries, pendingQueueCount, queuePaused, loadQueue]);

  /** The caret can only be restored after React commits the new value, so the
   *  requested position is parked here and applied in the layout phase. */
  const pendingCaretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    const textarea = composer.inputRef.current;
    if (!textarea || textarea.value !== input) return;
    pendingCaretRef.current = null;
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
  }, [input, composer.inputRef]);

  /** A file chip inserts its name at the caret as plain text. A `@` reference
   *  token is a bound range, so the document helper drops a binding the
   *  insertion cuts through instead of leaving offsets that no longer match. */
  const insertAtCaret = (text: string) => {
    if (!text) return;
    const textarea = composer.inputRef.current;
    const next = insertComposerText({ value: input, entities: composer.entities }, text, textarea?.selectionStart ?? input.length, textarea?.selectionEnd ?? input.length);
    composer.setEntities(next.entities);
    setInput(next.value);
    pendingCaretRef.current = next.caret;
  };

  /** Editing means moving the message back into the composer: cancel first, so a
   *  failed cancel leaves the queue and the draft untouched, and never overwrite
   *  text the user is writing — that loss cannot be undone. */
  const editInComposer = async (entry: QueuedMessage) => {
    if (composer.input.trim()) {
      composer.inputRef.current?.focus();
      toast(t("conversation.queue.composerBusy"), "info");
      return;
    }
    try { await cancelQueuedMessage(entry.id); }
    catch { toast(t("conversation.queue.updateFailed"), "error"); return; }
    // The queue only carries plain text, so stale entities would no longer match it.
    composer.setEntities([]);
    setInput(entry.text);
    composer.inputRef.current?.focus();
  };

  return (
    <div className={cn("px-4 sm:px-8 shrink-0 max-md:max-h-[calc(var(--workspace-viewport-height,100dvh)*0.7)] max-md:overflow-y-auto pb-[max(0.5rem,env(safe-area-inset-bottom))] md:pb-1", showWelcome ? "pt-0 md:py-0" : "pt-1")}>
      <Suspense fallback={null}>
        <ComposerTodo />
      </Suspense>
      <div className="relative mx-auto max-w-[var(--conversation-composer-width)]">
        <McpDiagnosticsNotice diagnostics={mcpDiagnostics} />
        {promptDeliveryNotice === "storage_unavailable" && <ComposerNotice>{t("conversation.promptDelivery.storageUnavailable")}</ComposerNotice>}
        {(promptRequestToDismiss || promptDeliveryNotice === "indeterminate") && (
          <ComposerNotice actions={promptRequestToDismiss && <button type="button" disabled={dismissingPrompt} onClick={() => { void endPromptWait(); }}>{t("conversation.promptDelivery.endWait")}</button>}>
            {t(promptRequestToDismiss ? "conversation.promptDelivery.waitingForConfirmation" : "conversation.promptDelivery.indeterminate")}
          </ComposerNotice>
        )}
        {retryRequest && <button type="button" onClick={() => { void sendPrompt(composedDraft, retryRequest.clientMessageId).catch(() => undefined); }} className="mb-2 text-xs text-accent hover:underline">{t("conversation.promptDelivery.retrySameRequest")}</button>}
        {steerRecoveries.filter((record) => record.cwd === workspaceCwd && record.sessionId === activeSessionId).map((record) => (
          <div key={record.clientMessageId} className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted">
            <span>{t("conversation.steerRecoveryLabel", { time: new Date(record.createdAt).toLocaleString() })}</span>
            <button type="button" disabled={checkingSteer !== null} className="text-accent hover:underline" onClick={() => { void checkSteer(record.clientMessageId); }}>
              {t("conversation.queue.checkDelivery")}
            </button>
            <button type="button" className="text-accent hover:underline" onClick={() => {
              if (!activeSessionId) return;
              if (dismissSteerRequest(workspaceCwd, activeSessionId, record.clientMessageId)) {
                window.dispatchEvent(new Event(DELIVERY_RECOVERY_CHANGED));
                toast(t("conversation.steerRecoveryDismissed"), "info");
              } else toast(t("conversation.promptDelivery.storageUnavailable"), "error");
            }}>{t("conversation.steerRecoveryDismiss")}</button>
            {retryableSteers.includes(record.clientMessageId) && (
              <button type="button" disabled={!canSend} className="text-accent hover:underline" onClick={() => { void composer.handleSend({ steerRecoveryId: record.clientMessageId }); }}>
                {t("conversation.steerRecoveryRetry")}
              </button>
            )}
          </div>
        ))}
        <QueuedMessagesPanel
          entries={queuedMessages}
          paused={queuePaused}
          onResume={resumeQueue}
          onEditInComposer={editInComposer}
          onCancel={cancelQueuedMessage}
          onRetry={retryQueuedMessage}
          onDispatch={dispatchQueuedMessage}
          onCheckDelivery={async (entry) => {
            if (!activeSessionId) return;
            const accepted = await getClient().checkQueueDelivery(activeSessionId, entry.id, workspaceCwd);
            await loadQueue();
            if (!accepted) toast(t("conversation.queue.indeterminate"), "info");
          }}
        />
        {model.loading && !model.modelError && !model.modelSetup && (
          <ComposerNotice>{t("conversation.loadingModelConfig")}</ComposerNotice>
        )}
        {(model.modelError || model.modelSetup) && (
          <ComposerNotice error={Boolean(model.modelError)} actions={model.modelSetup && !model.modelError && model.models.length > 0
            ? undefined
            : <button type="button" onClick={() => openSettings(workspaceCwd, "models")}>{t("settings.models.title")}</button>}>
            {model.modelError ?? model.modelSetup}
          </ComposerNotice>
        )}
        <div ref={setApprovalNoticeTarget} />
        {composer.commandNotice && <ComposerNotice>{composer.commandNotice}</ComposerNotice>}
        {/* Fixed 36px fade band above the composer card (reference:
            ConversationRoot composer seat gradient). The card sits at the
            bottom of the column, so the band softens the transcript edge
            scrolling into it. */}
        {!showWelcome && !interactionPending && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-full h-[var(--composer-fade-height)] bg-gradient-to-t from-[var(--bg)] to-transparent"
          />
        )}
        <div
          className={cn(
            "ui-composer composer-container relative mx-auto max-w-[var(--conversation-composer-width)] rounded-composer",
            composer.dragOver && "border-accent bg-accent-soft/40",
          )}
          onDragOver={composer.handleDragOver}
          onDragLeave={() => composer.setDragOver(false)}
          onDrop={composer.handleDrop}
        >
          {workspaceReferences.length > 0 && (
            <div className="border-b border-faint px-3 py-2">
              <div className="flex flex-wrap gap-1.5">
                {workspaceReferences.map((reference) => (
                  <span key={reference.path} className="flex max-w-full items-center gap-1 rounded-input bg-accent/5 px-2 py-1 font-mono text-[11px] text-text ring-1 ring-accent/20">
                    <button type="button" className="flex min-w-0 items-center gap-1 text-left" title={`${t("conversation.clickToInsert")} ${reference.path}`} aria-label={`${t("conversation.clickToInsert")} ${reference.path}`} onClick={() => { setInput(input ? `${input} ${reference.path}` : reference.path); composer.inputRef.current?.focus(); }}>
                    {reference.imageRegion ? <img src={previewUrl(reference.path, "workspace", workspaceCwd)} alt="" className="h-9 w-12 rounded object-contain" /> : reference.isDir ? <FolderOpen size={11} className="shrink-0 text-accent" /> : <File size={11} className="shrink-0 text-accent" />}
                    <span className="truncate">{reference.imageRegion ?? reference.path}</span></button>
                    <button type="button" aria-label={t("conversation.removeReference", { name: reference.name })} onClick={(event) => { event.stopPropagation(); onRemoveWorkspaceReference(workspaceCwd, reference.path, reference.conversationKey); }} className="shrink-0 text-muted hover:text-error-text">
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
          {files.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2">
              {files.map((file, index) => (
                <span key={index} className="flex min-w-0 items-center gap-1 rounded-input bg-surface-2 px-2 py-1 font-mono text-[11px] text-text ring-1 ring-border">
                  <button type="button" onClick={() => insertAtCaret(file.name)} title={`${t("conversation.insertFileName")} ${file.name}`} aria-label={`${t("conversation.insertFileName")} ${file.name}`} className="min-w-0 truncate text-left transition-colors hover:text-accent">{file.name}</button>
                  <button type="button" aria-label={t("conversation.removeAttachment", { name: file.name })} onClick={() => setFiles((current) => current.filter((_, fileIndex) => fileIndex !== index))} className="text-muted hover:text-error-text">
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {quote && <MessageQuoteCard quote={quote} onRemove={() => clearQuote(quote.source)} />}
          <MentionComposer
            cwd={workspaceCwd}
            value={input}
            entities={composer.entities}
            onChange={(value, _mentions, entities) => { setInput(value); composer.setEntities(entities); }}
            onKeyDown={composer.handleKeyDown}
            onCompositionStart={() => { composer.composingRef.current = true; setComposing(true); }}
            onCompositionEnd={() => { setTimeout(() => { composer.composingRef.current = false; setComposing(false); }, 0); }}
            inputRef={composer.inputRef}
            composing={composing}
            composingRef={composer.composingRef}
            placeholder={composer.dragOver ? t("conversation.dropFiles") : mobile && research.prompt === t("conversation.defaultPrompt") ? t("conversation.mobilePrompt") : research.prompt}
          />
          <div className="composer-toolbar flex items-center justify-between gap-2 px-3 pb-2">
            <div className="composer-toolbar-start flex min-w-0 flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => composer.fileInputRef.current?.click()}
                aria-label={t("conversation.attach")}
                title={t("conversation.attach")}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-input text-muted [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-colors hover:bg-surface-2 hover:text-text"
              >
                <Plus size={15} />
              </button>
              <ApprovalModeMenu cwd={workspaceCwd} sessionId={activeSessionId} disabled={working || interactionPending} noticeTarget={approvalNoticeTarget} />
              <button type="button" aria-label={t("researchPlan.reviewFirst")} title={t("researchPlan.reviewFirst")}
                aria-pressed={composer.reviewPlan === true} disabled={working || interactionPending}
                onClick={() => composer.setReviewPlan(!composer.reviewPlan)}
                className={cn("flex min-h-7 items-center gap-1 rounded-input px-2 py-1 text-xs disabled:opacity-50", composer.reviewPlan ? "bg-accent/10 text-accent" : "text-muted hover:bg-surface-2 hover:text-text")}>
                <ListChecks size={14} aria-hidden />
                <span className="hidden sm:inline">{t("researchPlan.reviewFirst")}</span>
              </button>
            </div>
            <input ref={composer.fileInputRef} type="file" multiple className="hidden" onChange={composer.handleFilePick} />
            <div className="composer-toolbar-end ml-auto flex min-w-0 items-center justify-end gap-1.5">
              {model.models.length > 0 && (
                <ModelControlMenu
                  models={model.models}
                  selectedModel={model.selectedModel}
                  needsModelSwitch={model.needsModelSwitch}
                  thinking={model.thinking}
                  thinkingLevels={model.thinkingLevels}
                  contextTokens={contextTokens}
                  contextWindow={contextWindow || model.selectedModelInfo?.context_window}
                  contextPercent={contextPercent}
                  compactionEnabled={compactionEnabled}
                  compactionThresholdPercent={compactionThresholdPercent}
                  disabled={modelControlsDisabled}
                  onModelChange={model.handleModelChange}
                  onThinkingChange={model.handleThinkingChange}
                />
              )}
              {supportsSpeechRecognition && !working && !interactionPending && (
                <Suspense fallback={null}>
                  <LazyComposerDictationControl
                    disabled={model.configuringModel}
                    lang={i18n.language}
                    workspaceCwd={workspaceCwd}
                    sessionId={activeSessionId}
                    draftKey={dictationDraftKey}
                    onTranscript={(text) => setInput((previous) => (previous ? `${previous} ${text}` : text))}
                  />
                </Suspense>
              )}
              {/* While a turn is running, a draft turns the action into
                  queue-send; clearing the draft restores Stop. */}
              {working ? (
                canSend ? (
                  <button
                    type="button"
                    aria-label={t("conversation.sendToQueue")}
                    title={t("conversation.queueSendHint")}
                    onClick={() => { void composer.handleSend().catch(() => undefined); }}
                    disabled={model.configuringModel || interactionPending || !model.selectedModel}
                    className={cn(
                      "flex h-[var(--send-button-size)] w-[var(--send-button-size)] shrink-0 items-center justify-center rounded-full [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-[background-color,color,transform,opacity] duration-fast ease-standard",
                      (model.selectedModel && !model.configuringModel && !interactionPending) ? "bg-text text-bg hover:opacity-90 active:scale-95" : "cursor-default bg-surface-2 text-muted",
                    )}
                  >
                    <ArrowUp size={16} />
                  </button>
                ) : (
                  <button type="button" aria-label={t("conversation.stopGeneration")} title={t("conversation.stopGeneration")} onClick={() => void onAbort().catch(() => undefined)} className="flex h-[var(--send-button-size)] w-[var(--send-button-size)] shrink-0 items-center justify-center rounded-full [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 bg-text text-bg transition-[background-color,color,transform] duration-fast ease-standard hover:bg-error-fill hover:text-accent-fg active:scale-95">
                    <Square size={14} fill="currentColor" />
                  </button>
                )
              ) : (
                <button
                  type="button"
                  aria-label={t("conversation.sendMessage")}
                  onClick={() => { void composer.handleSend().catch(() => undefined); }}
                  disabled={working || model.configuringModel || interactionPending || !model.selectedModel || (!activeSessionId && status === "connecting") || !canSend}
                  className={cn(
                    "flex h-[var(--send-button-size)] w-[var(--send-button-size)] shrink-0 items-center justify-center rounded-full [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 transition-[background-color,color,transform,opacity] duration-fast ease-standard",
                    (model.selectedModel && !model.configuringModel && !interactionPending && (activeSessionId || status !== "connecting") && canSend) ? "bg-text text-bg hover:opacity-90 active:scale-95" : "cursor-default bg-surface-2 text-muted",
                  )}
                >
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
        {!showWelcome && <ConversationStatsLine stats={sessionStats} />}
      </div>
    </div>
  );
}
