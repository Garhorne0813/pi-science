import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { ComposerDictationControl } from "./ComposerDictationControl";

describe("ComposerDictationControl", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("hides cleanly when SpeechRecognition is unsupported", () => {
    vi.stubGlobal("SpeechRecognition", undefined);
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    render(
      <AstryxTestWrapper>
        <div data-testid="dictation-slot">
          <ComposerDictationControl onTranscript={vi.fn()} />
        </div>
      </AstryxTestWrapper>,
    );
    expect(screen.getByTestId("dictation-slot")).toBeEmptyDOMElement();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders a voice dictation trigger and forwards recognized transcripts", () => {
    const instances: MockSpeechRecognition[] = [];

    class MockSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onresult: ((event: unknown) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;

      constructor() {
        instances.push(this);
      }

      start = vi.fn(() => {
        this.onstart?.();
      });
      stop = vi.fn(() => {
        this.onend?.();
      });
      abort = vi.fn(() => {
        this.onend?.();
      });
    }

    vi.stubGlobal("SpeechRecognition", MockSpeechRecognition);
    const onTranscript = vi.fn();

    render(
      <AstryxTestWrapper>
        <ComposerDictationControl lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    const button = screen.getByRole("button", { name: /voice input|dictation|microphone/i });
    fireEvent.click(button);
    expect(instances[0]?.start).toHaveBeenCalledOnce();

    act(() => {
      instances[0]?.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, length: 1, 0: { transcript: " plot residuals " } }],
      });
    });
    expect(onTranscript).toHaveBeenCalledWith("plot residuals");
  });
});
