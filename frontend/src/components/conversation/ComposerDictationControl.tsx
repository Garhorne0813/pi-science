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
 * A stopped operation keeps its final transcript: `stop()` lets the engine
 * deliver the audio it already collected, so a result that arrives after the
 * button was pressed still belongs to the draft it was spoken in. Only leaving
 * the draft (identity change), disabling the composer, cancelling the press or
 * unmounting aborts recognition and invalidates its results.
 *
 * Astryx starts every operation with `recognitionRef.current?.abort()` and a
 * fresh SpeechRecognition instance, so results from a previous operation are
 * already discarded by the browser; no generation counter is needed here.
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
  // True once the current operation has been abandoned; its final transcript is
  // dropped. A normal stop leaves it false until the operation ends.
  const cancelledRef = useRef(false);
  // True from the press that starts an operation until its `end` event, so a
  // context change cancels even before the permission prompt resolves.
  const inFlightRef = useRef(false);

  const handleResult = useCallback(
    (transcript: string) => {
      if (disabledRef.current || cancelledRef.current) return;
      const trimmed = transcript.trim();
      if (trimmed) onTranscript(trimmed);
    },
    [onTranscript],
  );

  const dictation = useChatDictation({
    lang,
    onResult: handleResult,
    onStart: () => {
      inFlightRef.current = true;
    },
    onEnd: () => {
      inFlightRef.current = false;
    },
  });
  const { abort, isListening, start, stop } = dictation;

  const cancelRecognition = useCallback(() => {
    cancelledRef.current = true;
    inFlightRef.current = false;
    abort();
  }, [abort]);

  // Changing draft invalidates whatever is in flight and releases the
  // microphone, so the previous conversation never keeps listening.
  const previousIdentityRef = useRef(identity);
  useEffect(() => {
    if (previousIdentityRef.current === identity) return;
    previousIdentityRef.current = identity;
    if (inFlightRef.current || isListening) cancelRecognition();
    else cancelledRef.current = true;
  }, [cancelRecognition, identity, isListening]);

  useEffect(() => {
    if (disabled) cancelRecognition();
  }, [cancelRecognition, disabled]);

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      inFlightRef.current = false;
      abort();
    };
  }, [abort]);

  // The first press starts, a press while listening stops and keeps the final
  // result, and a press while the permission prompt is still pending cancels.
  const toggle = useCallback(() => {
    if (disabledRef.current) return;
    if (isListening) {
      stop();
      return;
    }
    if (inFlightRef.current) {
      cancelRecognition();
      return;
    }
    cancelledRef.current = false;
    inFlightRef.current = true;
    start();
  }, [cancelRecognition, isListening, start, stop]);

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

  const buttonDictation = disabled ? { ...dictation, toggle: () => {} } : { ...dictation, toggle };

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
