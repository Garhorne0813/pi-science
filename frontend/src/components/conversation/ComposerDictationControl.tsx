import { useCallback, useEffect, useRef, type SyntheticEvent } from "react";
import { ChatDictationButton, useChatDictation } from "@astryxdesign/core/Chat";

export interface ComposerDictationControlProps {
  disabled?: boolean;
  lang?: string;
  /** Session the composer belongs to; late results for another session are dropped. */
  sessionId?: string | null;
  onTranscript: (text: string) => void;
}

/** Voice dictation button wired to Astryx `useChatDictation` and hidden when SpeechRecognition is unsupported. */
export function ComposerDictationControl({
  disabled = false,
  lang,
  sessionId = null,
  onTranscript,
}: ComposerDictationControlProps) {
  const wrapperRef = useRef<HTMLSpanElement | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;
  const listeningSessionRef = useRef<string | null | undefined>(undefined);
  const wasListeningRef = useRef(false);

  const handleResult = useCallback((transcript: string) => {
    if (disabledRef.current) return;
    const startedSession = listeningSessionRef.current;
    if (startedSession !== undefined && startedSession !== sessionIdRef.current) return;
    const trimmed = transcript.trim();
    if (trimmed) onTranscript(trimmed);
  }, [onTranscript]);

  const dictation = useChatDictation({ lang, onResult: handleResult });
  const stopDictation = dictation.stop;

  useEffect(() => {
    if (dictation.isListening && !wasListeningRef.current) {
      listeningSessionRef.current = sessionIdRef.current;
    }
    wasListeningRef.current = dictation.isListening;
  }, [dictation.isListening]);

  useEffect(() => {
    if (disabled && dictation.isListening) stopDictation();
  }, [disabled, dictation.isListening, stopDictation]);

  // `inert` takes the wrapper (and the Astryx button inside it) out of the tab
  // order and blocks pointer/keyboard activation; the capture handlers below
  // also cover environments that do not implement inert yet.
  useEffect(() => {
    const node = wrapperRef.current;
    if (!node) return;
    if (disabled) node.setAttribute("inert", "");
    else node.removeAttribute("inert");
  }, [disabled]);

  if (!dictation.isSupported) return null;

  const blockWhenDisabled = (event: SyntheticEvent) => {
    if (!disabledRef.current) return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <span
      ref={wrapperRef}
      data-testid="dictation-control"
      aria-disabled={disabled || undefined}
      data-disabled={disabled ? "true" : undefined}
      className={disabled ? "opacity-50" : undefined}
      onPointerDownCapture={blockWhenDisabled}
      onClickCapture={blockWhenDisabled}
      onKeyDownCapture={blockWhenDisabled}
      onFocusCapture={(event) => {
        if (disabledRef.current && event.target instanceof HTMLElement) event.target.blur();
      }}
    >
      <ChatDictationButton dictation={dictation} size="sm" isHiddenWhenUnsupported />
    </span>
  );
}
