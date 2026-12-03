import { useEffect } from "react";
import { ChatDictationButton, useChatDictation } from "@astryxdesign/core/Chat";

export interface ComposerDictationControlProps {
  disabled?: boolean;
  lang?: string;
  onTranscript: (text: string) => void;
}

/** Voice dictation button wired to Astryx `useChatDictation` and hidden when SpeechRecognition is unsupported. */
export function ComposerDictationControl({
  disabled = false,
  lang,
  onTranscript,
}: ComposerDictationControlProps) {
  const dictation = useChatDictation({
    lang,
    onResult: (transcript) => {
      const trimmed = transcript.trim();
      if (trimmed) onTranscript(trimmed);
    },
  });

  useEffect(() => {
    if (disabled && dictation.isListening) {
      dictation.stop();
    }
  }, [dictation, disabled]);

  if (!dictation.isSupported) return null;

  return (
    <span className={disabled ? "pointer-events-none opacity-50" : undefined}>
      <ChatDictationButton dictation={dictation} size="sm" isHiddenWhenUnsupported />
    </span>
  );
}
