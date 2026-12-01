import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { ComposerDictationControl } from "./ComposerDictationControl";

class MockSpeechRecognition {
  continuous = false;
  interimResults = false;
  lang = "";
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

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

function stubSpeechRecognition() {
  const instances: MockSpeechRecognition[] = [];
  class RecordingSpeechRecognition extends MockSpeechRecognition {
    constructor() {
      super();
      instances.push(this);
    }
  }
  vi.stubGlobal("SpeechRecognition", RecordingSpeechRecognition);
  return instances;
}

const emitResult = (instance: MockSpeechRecognition | undefined, transcript: string) => {
  act(() => {
    instance?.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript } }],
    });
  });
};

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
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();

    render(
      <AstryxTestWrapper>
        <ComposerDictationControl lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    const button = screen.getByRole("button", { name: /voice input|dictation|microphone/i });
    fireEvent.click(button);
    expect(instances[0]?.start).toHaveBeenCalledOnce();

    emitResult(instances[0], " plot residuals ");
    expect(onTranscript).toHaveBeenCalledWith("plot residuals");
  });

  it("blocks pointer and keyboard activation while disabled", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    render(
      <AstryxTestWrapper>
        <ComposerDictationControl disabled onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    const wrapper = screen.getByTestId("dictation-control");
    expect(wrapper).toHaveAttribute("aria-disabled", "true");
    expect(wrapper).toHaveAttribute("data-disabled", "true");
    expect(wrapper).toHaveAttribute("inert");

    const button = screen.getByRole("button", { name: /voice input|dictation|microphone/i });
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.pointerDown(button);
    expect(instances).toHaveLength(0);
  });

  it("stops listening when it becomes disabled and drops the late transcript", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = render(
      <AstryxTestWrapper>
        <ComposerDictationControl sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(screen.getByRole("button", { name: /voice input|dictation|microphone/i }));
    expect(instances[0]?.start).toHaveBeenCalledOnce();

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl disabled sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    expect(instances[0]?.stop).toHaveBeenCalled();

    emitResult(instances[0], "late transcript");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops late transcripts once the composer switched session", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = render(
      <AstryxTestWrapper>
        <ComposerDictationControl sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(screen.getByRole("button", { name: /voice input|dictation|microphone/i }));

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl sessionId="session-2" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    emitResult(instances[0], "wrong session");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("still forwards a late transcript for the session that was listening", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    render(
      <AstryxTestWrapper>
        <ComposerDictationControl sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    const button = screen.getByRole("button", { name: /voice input|dictation|microphone/i });
    fireEvent.click(button);
    fireEvent.click(button);

    emitResult(instances[0], "late but same session");
    expect(onTranscript).toHaveBeenCalledWith("late but same session");
  });
});
