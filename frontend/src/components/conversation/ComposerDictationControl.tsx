import { useCallback, useLayoutEffect, useRef } from "react";
import { ChatDictationButton, useChatDictation } from "@astryxdesign/core/Chat";

export interface ComposerDictationControlProps {
  disabled?: boolean;
  lang?: string;
  /** Workspace that owns the composer draft; part of the recognition identity. */
  workspaceCwd?: string | null;
  /** Session the composer belongs to, or null for the unsaved (blank) draft. */
  sessionId?: string | null;
  draftKey?: string;
  onTranscript: (text: string) => void;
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
 * The patched Astryx hook filters events by their originating recognition
 * instance, including events queued before abort.
 */
export function ComposerDictationControl({
  disabled = false,
  lang,
  workspaceCwd = null,
  sessionId = null,
  draftKey,
  onTranscript,
}: ComposerDictationControlProps) {
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  // True from the press that starts an operation until its `end` event, so a
  // context change cancels even before the permission prompt resolves.
  const inFlightRef = useRef(false);

  const handleResult = useCallback(
    (transcript: string) => {
      if (disabledRef.current) return;
      const trimmed = transcript.trim();
      if (trimmed) onTranscript(trimmed);
    },
    [onTranscript],
  );

  const dictation = useChatDictation({
    lang,
    onResult: handleResult,
    onEnd: () => {
      inFlightRef.current = false;
    },
  });
  const { abort, isListening, start, stop } = dictation;

  const cancelRecognition = useCallback(() => {
    inFlightRef.current = false;
    abort();
  }, [abort]);

  // Invalidate the operation at the commit that changes its owner, including
  // navigation between unsaved drafts in the same workspace.
  useLayoutEffect(() => cancelRecognition, [cancelRecognition, draftKey, sessionId, workspaceCwd]);

  useLayoutEffect(() => {
    if (disabled) cancelRecognition();
  }, [cancelRecognition, disabled]);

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
    inFlightRef.current = true;
    start();
  }, [cancelRecognition, isListening, start, stop]);

  // Native `inert` removes the wrapper and the button inside it from the tab
  // order and blocks pointer/keyboard activation without simulating disabled
  // behaviour with capture handlers.
  if (!dictation.isSupported) return null;

  const buttonDictation = disabled ? { ...dictation, toggle: () => {} } : { ...dictation, toggle };

  return (
    <span
      inert={disabled}
      data-testid="dictation-control"
      aria-disabled={disabled || undefined}
      data-disabled={disabled ? "true" : undefined}
      className={disabled ? "opacity-50" : undefined}
    >
      <ChatDictationButton dictation={buttonDictation} size="sm" isHiddenWhenUnsupported />
    </span>
  );
}
