import { useCallback, useEffect, useRef } from "react";
import { ChatDictationButton, useChatDictation } from "@astryxdesign/core/Chat";

export interface ComposerDictationControlProps {
  disabled?: boolean;
  lang?: string;
  /** Workspace that owns the composer draft; part of the recognition identity. */
  workspaceCwd?: string | null;
  /** Session the composer belongs to, or null for the unsaved (blank) draft. */
  sessionId?: string | null;
  onTranscript: (text: string) => void;
}

/**
 * Identity of the draft the microphone belongs to. Two blank drafts in
 * different workspaces are distinct, and the blank draft is distinct from
 * every session draft.
 */
function dictationIdentity(workspaceCwd: string | null, sessionId: string | null): string {
  return JSON.stringify([workspaceCwd ?? null, sessionId ?? null]);
}

/**
 * Voice dictation button wired to Astryx `useChatDictation` and hidden when
 * SpeechRecognition is unsupported.
 *
 * A transcript is only accepted for the recognition operation that is still
 * running in the same draft: every context change and every stop/abort bumps a
 * generation counter, so a result that arrives after the composer moved on can
 * never be appended to another draft.
 */
export function ComposerDictationControl({
  disabled = false,
  lang,
  workspaceCwd = null,
  sessionId = null,
  onTranscript,
}: ComposerDictationControlProps) {
  const identity = dictationIdentity(workspaceCwd, sessionId);
  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const generationRef = useRef(0);
  const acceptedGenerationRef = useRef<number | null>(null);
  const wasListeningRef = useRef(false);

  const handleResult = useCallback(
    (transcript: string) => {
      if (disabledRef.current) return;
      if (acceptedGenerationRef.current === null) return;
      if (acceptedGenerationRef.current !== generationRef.current) return;
      const trimmed = transcript.trim();
      if (trimmed) onTranscript(trimmed);
    },
    [onTranscript],
  );

  const dictation = useChatDictation({ lang, onResult: handleResult });
  const { abort, isListening, stop } = dictation;

  // Changing draft invalidates whatever is in flight and releases the
  // microphone, so the previous conversation never keeps listening.
  const previousIdentityRef = useRef(identity);
  useEffect(() => {
    if (previousIdentityRef.current === identity) return;
    previousIdentityRef.current = identity;
    generationRef.current += 1;
    acceptedGenerationRef.current = null;
    if (isListening) abort();
  }, [abort, identity, isListening]);

  // One generation per recognition operation. The counter only moves forward,
  // so returning to a previous draft cannot make an old result look current.
  useEffect(() => {
    if (isListening && !wasListeningRef.current) {
      generationRef.current += 1;
      acceptedGenerationRef.current = generationRef.current;
    }
    if (!isListening) acceptedGenerationRef.current = null;
    wasListeningRef.current = isListening;
  }, [isListening]);

  useEffect(() => {
    if (disabled && isListening) stop();
  }, [disabled, isListening, stop]);

  // Native `inert` removes the wrapper and the button inside it from the tab
  // order and blocks pointer/keyboard activation without simulating disabled
  // behaviour with capture handlers.
  useEffect(() => {
    const node = wrapperRef.current;
    if (!node) return;
    if (disabled) node.setAttribute("inert", "");
    else node.removeAttribute("inert");
  }, [disabled]);

  if (!dictation.isSupported) return null;

  // The toggle is the component's own action, so it refuses to start while
  // disabled even where `inert` is not implemented.
  const buttonDictation = disabled ? { ...dictation, toggle: () => {} } : dictation;

  return (
    <span
      ref={wrapperRef}
      data-testid="dictation-control"
      aria-disabled={disabled || undefined}
      data-disabled={disabled ? "true" : undefined}
      className={disabled ? "opacity-50" : undefined}
    >
      <ChatDictationButton dictation={buttonDictation} size="sm" isHiddenWhenUnsupported />
    </span>
  );
}
