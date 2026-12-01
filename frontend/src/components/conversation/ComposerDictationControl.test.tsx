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

const dictationButton = () => screen.getByRole("button", { name: /voice input|dictation|microphone/i });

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
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    fireEvent.click(dictationButton());
    expect(instances[0]?.start).toHaveBeenCalledOnce();

    emitResult(instances[0], " plot residuals ");
    expect(onTranscript).toHaveBeenCalledWith("plot residuals");
  });

  it("blocks activation while disabled without simulating it through DOM capture", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    render(
      <AstryxTestWrapper>
        <ComposerDictationControl disabled workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    const wrapper = screen.getByTestId("dictation-control");
    expect(wrapper).toHaveAttribute("aria-disabled", "true");
    expect(wrapper).toHaveAttribute("data-disabled", "true");
    expect(wrapper).toHaveAttribute("inert");

    const button = dictationButton();
    fireEvent.click(button);
    fireEvent.pointerDown(button);
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.keyDown(button, { key: " " });
    expect(instances).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("stops listening when it becomes disabled and drops the late transcript", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = render(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(dictationButton());
    expect(instances[0]?.start).toHaveBeenCalledOnce();

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl disabled workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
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
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(dictationButton());

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-2" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    emitResult(instances[0], "wrong session");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops a late transcript after switching between two blank drafts in different workspaces", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = render(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId={null} onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(dictationButton());

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-b" sessionId={null} onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    emitResult(instances[0], "blank draft of project a");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("aborts recognition when the draft changes while listening", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = render(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(dictationButton());

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-b" sessionId="session-2" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    expect(instances[0]?.abort).toHaveBeenCalledOnce();
  });

  it("drops a transcript after returning to the same draft (A → B → A)", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = render(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    fireEvent.click(dictationButton());

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-b" sessionId="session-2" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    emitResult(instances[0], "transcript from the abandoned project");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops a transcript that arrives after dictation stopped", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    render(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    const button = dictationButton();
    fireEvent.click(button);
    fireEvent.click(button);

    emitResult(instances[0], "late but same session");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("forwards transcripts for a new recognition operation in the same draft", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    render(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    const button = dictationButton();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(instances).toHaveLength(2);

    emitResult(instances[1], "second attempt");
    expect(onTranscript).toHaveBeenCalledWith("second attempt");
  });
});
