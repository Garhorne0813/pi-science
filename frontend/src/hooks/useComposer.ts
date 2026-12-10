import { pendingSteerRequests, promptContentDigest } from "../lib/client/prompt-request-cache";
import { v4 as uuidv4 } from "uuid";
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { blankComposerDraftKey, sessionKey } from "../lib/client/session-key";
import { useRuntimeStore } from "../lib/agent-runtime";
import { useUiStore } from "../lib/ui";
import { apiRequest } from "../lib/client/api";
import { injectWorkspaceReferences, readWorkspaceReferenceDrag, WORKSPACE_REFERENCE_MIME } from "../lib/files";
import { useFeedback } from "../components/feedback/feedback-context";
import type { ResearchStarter } from "../components/conversation/ResearchModePicker";
import { injectSubagentMentions } from "../lib/conversation";
import { EMPTY_COMPOSER_DRAFT, inlineWorkspaceReferences, validComposerEntities, type ComposerEntity } from "../lib/conversation/composer-document";
import { useActiveMessageQuote, useMessageQuoteStore } from "../lib/conversation/message-quote";
import { composeQuotedPrompt } from "../lib/conversation/quoted-message";

/** Restore a blank research draft when an auxiliary page returns to its
 *  source. The destination is a fresh history entry, so move the saved draft
 *  to the new blank key instead of dropping it with the old entry. */
function adoptBlankComposerDraft(fromKey: string, toKey: string): boolean {
  const drafts = useRuntimeStore.getState().composerDrafts;
  const source = drafts[fromKey];
  if (!source || fromKey === toKey) return false;
  const target = drafts[toKey];
  if (target && (target.value || target.files.length || target.entities.length || target.uploads?.length)) return false;
  const next = { ...drafts, [toKey]: source };
  delete next[fromKey];
  useRuntimeStore.setState({ composerDrafts: next });
  return true;
}

/** Keep both drafts reachable if the new session already has a draft. */
function adoptComposerDraft(cwd: string, blankKey: string, sessionId: string): boolean {
  const drafts = useRuntimeStore.getState().composerDrafts;
  const { workspaceReferences, moveWorkspaceReferences } = useUiStore.getState();
  const hasReferences = (key: string) => workspaceReferences.some(
    (item) => item.cwd === cwd && item.conversationKey === key,
  );
  const blank = drafts[blankKey];
  if (!blank && !hasReferences(blankKey)) return true;
  const targetKey = sessionKey(cwd, sessionId);
  if (drafts[targetKey] || hasReferences(sessionId)) return false;

  if (blank) {
    const next = { ...drafts, [targetKey]: blank };
    delete next[blankKey];
    useRuntimeStore.setState({ composerDrafts: next });
  }
  moveWorkspaceReferences(cwd, blankKey, sessionId);
  return true;
}

function uploadDraftKey(originalKey: string, upload: symbol): string | undefined {
  const drafts = useRuntimeStore.getState().composerDrafts;
  if (drafts[originalKey]?.uploads?.includes(upload)) return originalKey;
  // A first send can move the draft while its upload request is still pending.
  return Object.keys(drafts).find((key) => drafts[key]?.uploads?.includes(upload));
}

/**
 * Composer state and send pipeline: attachments, drag-and-drop, IME guards,
 * slash-command dispatch, and conversation-native research skill invocation.
 */
export function useComposer(params: {
  cwd: string;
  conversationKey?: string | null;
  selectedModel: string;
  configuringModel?: boolean;
  research: {
    mode: ResearchStarter | null;
    setMode: (mode: ResearchStarter | null) => void;
  };
  /** Fired right before a real message is dispatched. */
  onSend?: () => void;
}) {
  const { cwd, conversationKey = null, selectedModel, configuringModel = false, research, onSend } = params;
  const { t } = useTranslation();
  const { toast } = useFeedback();
  const navigate = useNavigate();
  const location = useLocation();
  const working = useRuntimeStore((s) => s.working);
  const sendPrompt = useRuntimeStore((s) => s.sendPrompt);
  const sendSteer = useRuntimeStore((s) => s.sendSteer);
  const enqueueMessage = useRuntimeStore((s) => s.enqueueMessage);
  const activeSessionId = useRuntimeStore((s) => s.activeSessionId);
  const draftKey = conversationKey ? sessionKey(cwd, conversationKey) : blankComposerDraftKey(cwd, location.key);
  const referenceScope = conversationKey ?? draftKey;
  const { value: input, files, entities } = useRuntimeStore(
    (s) => s.composerDrafts[draftKey] ?? EMPTY_COMPOSER_DRAFT,
  );
  const setDraft = useRuntimeStore((s) => s.setDraft);
  const updateComposerDraft = useRuntimeStore((s) => s.updateComposerDraft);
  const quote = useActiveMessageQuote();
  const composerRevisionRef = useRef(0);
  const setInput = useCallback((value: SetStateAction<string>) => {
    composerRevisionRef.current += 1;
    setDraft(value, draftKey);
  }, [draftKey, setDraft]);
  const setFiles = useCallback((value: SetStateAction<File[]>) => {
    composerRevisionRef.current += 1;
    updateComposerDraft(draftKey, (draft) => ({
      ...draft, files: typeof value === "function" ? value(draft.files) : value,
    }));
  }, [draftKey, updateComposerDraft]);
  const setEntities = useCallback((value: SetStateAction<ComposerEntity[]>) => {
    composerRevisionRef.current += 1;
    updateComposerDraft(draftKey, (draft) => ({
      ...draft, entities: typeof value === "function" ? value(draft.entities) : value,
    }));
  }, [draftKey, updateComposerDraft]);
  const clearDraft = () => {
    composerRevisionRef.current += 1;
    updateComposerDraft(draftKey, () => EMPTY_COMPOSER_DRAFT);
  };
  const validEntities = useMemo(() => validComposerEntities(input, entities), [input, entities]);
  const mentions = useMemo(() => validEntities.flatMap((entity) => entity.kind === "mention"
    ? [{ id: entity.id, name: entity.name, start: entity.start, end: entity.end }] : []), [validEntities]);
  const inlineReferences = useMemo(() => inlineWorkspaceReferences(validEntities), [validEntities]);
  const [dragOver, setDragOver] = useState(false);
  const [commandNotice, setCommandNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // Track IME composition state ourselves because some browsers fire
  // compositionend before keydown, making isComposing unreliable for
  // Enter-to-confirm-raw-pinyin use cases.
  const composingRef = useRef(false);
  const allWorkspaceReferences = useUiStore((state) => state.workspaceReferences);
  const workspaceReferences = useMemo(
    () => allWorkspaceReferences.filter((item) => item.cwd === cwd && item.conversationKey === referenceScope),
    [allWorkspaceReferences, cwd, referenceScope],
  );
  const clearWorkspaceReferences = useUiStore((state) => state.clearWorkspaceReferences);
  const addWorkspaceReference = useUiStore((state) => state.addWorkspaceReference);
  const composerContextRef = useRef<{ cwd: string; draftKey: string; conversationKey: string | null; sessionId: string | null } | null>(null);

  useEffect(() => {
    const unsubscribeRuntime = useRuntimeStore.subscribe((state, previous) => {
      const currentDraft = state.composerDrafts[draftKey];
      const previousDraft = previous.composerDrafts[draftKey];
      if (currentDraft !== previousDraft || (previous.activeSessionId !== null && state.activeSessionId !== previous.activeSessionId)) composerRevisionRef.current += 1;
    });
    const unsubscribeUi = useUiStore.subscribe((state, previous) => {
      const current = state.workspaceReferences.filter((reference) => reference.cwd === cwd && reference.conversationKey === referenceScope);
      const before = previous.workspaceReferences.filter((reference) => reference.cwd === cwd && reference.conversationKey === referenceScope);
      if (current.length !== before.length || current.some((reference, index) => reference !== before[index])) composerRevisionRef.current += 1;
    });
    return () => { unsubscribeRuntime(); unsubscribeUi(); composerRevisionRef.current += 1; };
  }, [cwd, draftKey, referenceScope]);

  useEffect(() => {
    const composerContext = { cwd, draftKey, conversationKey, sessionId: activeSessionId };
    const previousContext = composerContextRef.current;
    composerContextRef.current = composerContext;
    if (previousContext && previousContext.draftKey !== draftKey) {
      setCommandNotice(null);
      setDragOver(false);
    }

    const adoptedRegionQuestionSession = Boolean((location.state as { preserveRegionQuestionDraft?: boolean } | null)?.preserveRegionQuestionDraft)
      && previousContext?.cwd === cwd && previousContext.conversationKey === null
      && conversationKey !== null && conversationKey === activeSessionId;
    if (adoptedRegionQuestionSession) {
      adoptComposerDraft(cwd, previousContext.draftKey, conversationKey);
    }
    const referenceSource = (location.state as { workspaceReferenceSource?: string } | null)?.workspaceReferenceSource;
    if (conversationKey === null && typeof referenceSource === "string" && referenceSource !== draftKey) {
      useUiStore.getState().moveWorkspaceReferences(cwd, referenceSource, draftKey);
    }
    const composerDraftSource = (location.state as { composerDraftSource?: string } | null)?.composerDraftSource;
    if (conversationKey === null && typeof composerDraftSource === "string" && composerDraftSource !== draftKey) {
      adoptBlankComposerDraft(composerDraftSource, draftKey);
    }
    // Other surfaces can supply an initial prompt, but never overwrite a draft.
    const initialDraft = (location.state as { initialDraft?: string } | null)?.initialDraft;
    if (initialDraft && !useRuntimeStore.getState().composerDrafts[draftKey]) {
      setInput(initialDraft);
    }
  }, [activeSessionId, conversationKey, cwd, draftKey, location.state, setInput]);

  const uploadFiles = useCallback(async (fileList: FileList | File[]) => {
    const upload = Symbol();
    updateComposerDraft(draftKey, (draft) => ({
      ...draft, uploads: [...(draft.uploads ?? []), upload],
    }));
    try {
      for (const file of Array.from(fileList)) {
        if (!uploadDraftKey(draftKey, upload)) break;
        const form = new FormData();
        form.append("file", file);
        try {
          await apiRequest(`/api/files/upload?cwd=${encodeURIComponent(cwd)}`, {
            method: "POST",
            body: form,
          });
          const owner = uploadDraftKey(draftKey, upload);
          if (owner) updateComposerDraft(owner, (draft) => ({ ...draft, files: [...draft.files, file] }));
        } catch (err) {
          if (uploadDraftKey(draftKey, upload))
            toast(err instanceof Error ? err.message : t("conversation.uploadError"), "error");
        }
      }
    } finally {
      const owner = uploadDraftKey(draftKey, upload);
      if (owner) updateComposerDraft(owner, (draft) => ({
        ...draft, uploads: draft.uploads?.filter((pending) => pending !== upload),
      }));
    }
  }, [cwd, draftKey, t, toast, updateComposerDraft]);

  const runSlashCommand = async (value: string): Promise<"handled" | "requires-session" | false> => {
    const match = value.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) return false;
    const [, name, rawArgs = ""] = match;
    const args = rawArgs.trim();
    if (name === "compact") {
      if (!activeSessionId) {
        toast(t("conversation.commandRequiresSession"), "error");
        return "requires-session";
      }
      await apiRequest(`/api/sessions/${encodeURIComponent(activeSessionId)}/compact?${new URLSearchParams({ cwd })}`, { method: "POST" });
      const current = composerContextRef.current;
      if (current?.draftKey === draftKey && current.sessionId === activeSessionId) {
        setCommandNotice(t("conversation.sessionCompacted"));
      }
      return "handled";
    }
    if (name === "export") {
      if (!activeSessionId) {
        toast(t("conversation.commandRequiresSession"), "error");
        return "requires-session";
      }
      const format = args === "jsonl" ? "jsonl" : "html";
      const params = new URLSearchParams({ cwd, format });
      window.open(`/api/sessions/${encodeURIComponent(activeSessionId)}/export?${params}`, "_blank", "noopener,noreferrer");
      return "handled";
    }
    return false;
  };

  const handleSend = async (options: { immediate?: boolean; steerRecoveryId?: string } = {}) => {
    const originalDraft = input;
    const text = input.trim();
    const references = [...inlineReferences, ...workspaceReferences].filter((reference, index, all) =>
      all.findIndex((other) => other.cwd === reference.cwd && other.path === reference.path) === index);
    if (!selectedModel || (!text && files.length === 0 && references.length === 0 && !quote) || configuringModel) return;

    const composeMessage = (body: string): string => {
      let message = body;
      if (files.length > 0) {
        const names = files.map((file) => file.name).join(", ");
        message = message
          ? `${message}\n\n[Attached files: ${names}]`
          : `I've uploaded these files: ${names}`;
      }
      message = injectSubagentMentions(message, mentions);
      message = injectWorkspaceReferences(message, references);
      // The quote goes in before the research header, so the skill line stays
      // the first thing the server reads.
      if (quote) message = composeQuotedPrompt(quote, message);
      const mode = research.mode;
      return mode ? `/skill:auto-research [Workflow: ${mode}]\n${message}` : message;
    };

    const recoveryId = options.steerRecoveryId;
    if (working || recoveryId) {
      // The queue is the default while a turn runs: ordinary Enter (or the send
      // button) appends to the queue so an accidental keystroke never reshapes
      // the running turn. Cmd/Ctrl+Enter is the explicit immediate delivery.
      // The draft, quote, mentions and attachments survive a rejected running
      // send, so the user can retry without retyping.
      const message = composeMessage(text);
      if (recoveryId) {
        const recovery = activeSessionId && pendingSteerRequests(cwd, activeSessionId)
          .find((record) => record.clientMessageId === recoveryId);
        if (!recovery || recovery.contentDigest !== promptContentDigest(message)) {
          toast(t("conversation.steerRecoveryDraftMismatch"), "error");
          return;
        }
      }
      const sendRevision = composerRevisionRef.current;
      try {
        if (options.immediate || recoveryId) await sendSteer(message, recoveryId ?? uuidv4());
        else await enqueueMessage(message);
      } catch (error) {
        const code = (error as { code?: string }).code;
        // A finished turn is not a prompt: say so instead of silently changing
        // what the user asked for. Queued sends do not need a running turn.
        if ((options.immediate || recoveryId) && code === "steer_unconfirmed") toast(t("conversation.steerUnconfirmed"), "error");
        else if ((options.immediate || recoveryId) && code === "not_running") toast(t("conversation.steerNotRunning"), "error");
        else toast(error instanceof Error ? error.message : t("conversation.runningSendFailed"), "error");
        return;
      }
      if (composerRevisionRef.current !== sendRevision) return;
      clearDraft();
      clearWorkspaceReferences(cwd, referenceScope);
      if (quote) useMessageQuoteStore.getState().clearQuote(quote.source);
      onSend?.();
      return;
    }

    // A quote turns the message into a real prompt, so a slash command cannot
    // swallow it. The quote would otherwise be dropped without a trace.
    if (!quote && text.startsWith("/") && mentions.length === 0 && files.length === 0 && references.length === 0) {
      const commandRevision = composerRevisionRef.current;
      const slashResult = await runSlashCommand(text);
      if (slashResult === "requires-session") return;
      if (slashResult === "handled") {
        if (composerContextRef.current?.draftKey === draftKey && composerRevisionRef.current === commandRevision) {
          clearDraft();
        }
        return;
      }
    }

    const message = composeMessage(text);
    const sentResearchMode = research.mode;

    const sentFiles = files;
    const sentReferences = workspaceReferences;
    const sentEntities = entities;
    const sentQuote = quote;
    clearDraft();
    research.setMode(null);
    clearWorkspaceReferences(cwd, referenceScope);
    if (sentQuote) useMessageQuoteStore.getState().clearQuote(sentQuote.source);
    const sentRevision = composerRevisionRef.current;
    onSend?.();
    // A late result belongs to the conversation that sent the prompt. The composer records
    // that context, so a user who opened another conversation meanwhile is left alone.
    void sendPrompt(message)
      .then((sentSessionId) => {
        // A first prompt on a workspace landing route (no :sessionId segment)
        // creates the session lazily. Adopt the new session id in the URL;
        // otherwise the route stays on the bare
        // workspace path and a later connect() without a sessionId clears the
        // thread back to the blank composer.
        if (!sentSessionId || conversationKey !== null || composerContextRef.current?.draftKey !== draftKey) return;
        if (!window.location.pathname.match(/\/session\/[^/]+$/)) {
          const replace = adoptComposerDraft(cwd, draftKey, sentSessionId);
          navigate(`/workspace/${encodeURIComponent(cwd)}/session/${encodeURIComponent(sentSessionId)}`, { replace });
        }
      })
      .catch(() => {
        // The thread keeps the failed message and its retry action when a newer draft owns the composer.
        const composer = composerContextRef.current;
        const state = useRuntimeStore.getState();
        if (composer?.draftKey !== draftKey || composerRevisionRef.current !== sentRevision || state.composerDrafts[draftKey]) return;
        updateComposerDraft(draftKey, () => ({ value: originalDraft, files: sentFiles, entities: sentEntities }));
        research.setMode(sentResearchMode);
        sentReferences.forEach((reference) => useUiStore.getState().addWorkspaceReference(reference));
        // The quote is restored with the draft it was sent with, and only then:
        // a user who already typed something new owns the composer again.
        if (sentQuote) useMessageQuoteStore.getState().setQuote(sentQuote);
      });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Skip when IME is composing (e.g. Chinese Pinyin user presses
    // Enter to confirm raw pinyin as English — that Enter belongs
    // to the IME, not the app).  We check both isComposing and our
    // own ref because some browsers fire compositionend before keydown.
    if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent as KeyboardEvent).isComposing && !composingRef.current) {
      e.preventDefault();
      void handleSend({ immediate: e.metaKey || e.ctrlKey });
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const reference = readWorkspaceReferenceDrag(e.dataTransfer);
    if (reference) {
      if (reference.cwd === cwd) addWorkspaceReference({ ...reference, conversationKey: referenceScope });
      return;
    }
    if (e.dataTransfer.files.length > 0) {
      void uploadFiles(e.dataTransfer.files);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (Array.from(e.dataTransfer.types).includes(WORKSPACE_REFERENCE_MIME)) e.dataTransfer.dropEffect = "link";
    e.preventDefault();
    setDragOver(true);
  };

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      void uploadFiles(e.target.files);
      e.target.value = "";
    }
  };

  return {
    input, setInput, entities, setEntities, mentions, files, setFiles, dragOver, setDragOver,
    fileInputRef, inputRef, composingRef, workspaceReferences, quote, commandNotice,
    handleSend, handleKeyDown, handleDrop, handleDragOver, handleFilePick,
  };
}
