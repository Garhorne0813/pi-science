import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { ComposerDictationControl } from "./ComposerDictationControl";

/** Minimal SpeechRecognition double with explicit lifecycle events, so a test
 *  can exercise the window between the press and `onstart`. */
class MockSpeechRecognition {
  continuous = false;
  interimResults = false;
  lang = "";
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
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

const emitStart = (instance: MockSpeechRecognition | undefined) => {
  act(() => instance?.onstart?.());
};

const emitEnd = (instance: MockSpeechRecognition | undefined) => {
  act(() => instance?.onend?.());
};

const emitResult = (instance: MockSpeechRecognition | undefined, transcript: string) => {
  act(() => {
    instance?.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, length: 1, 0: { transcript } }],
    });
  });
};

const dictationButton = () => screen.getByRole("button", { name: /voice input|dictation|microphone/i });

const renderControl = (onTranscript: () => void, props: { workspaceCwd?: string; sessionId?: string | null; disabled?: boolean } = {}) =>
  render(
    <AstryxTestWrapper>
      <ComposerDictationControl
        workspaceCwd={props.workspaceCwd ?? "/proj-a"}
        sessionId={props.sessionId === undefined ? "session-1" : props.sessionId}
        disabled={props.disabled}
        lang="en-US"
        onTranscript={onTranscript}
      />
    </AstryxTestWrapper>,
  );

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
    renderControl(onTranscript);

    fireEvent.click(dictationButton());
    expect(instances[0]?.start).toHaveBeenCalledOnce();
    emitStart(instances[0]);

    emitResult(instances[0], " plot residuals ");
    expect(onTranscript).toHaveBeenCalledWith("plot residuals");
  });

  it("blocks activation while disabled without simulating it through DOM capture", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    renderControl(onTranscript, { disabled: true });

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

  it("keeps the final transcript of a normal stop, even after the end event", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    renderControl(onTranscript);

    const button = dictationButton();
    fireEvent.click(button);
    emitStart(instances[0]);
    fireEvent.click(button);
    expect(instances[0]?.stop).toHaveBeenCalledOnce();

    emitEnd(instances[0]);
    emitResult(instances[0], "audio collected before the stop");
    expect(onTranscript).toHaveBeenCalledWith("audio collected before the stop");
  });

  it("drops the transcript of an operation cancelled by disabling the composer", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = renderControl(onTranscript);
    fireEvent.click(dictationButton());
    emitStart(instances[0]);

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl disabled workspaceCwd="/proj-a" sessionId="session-1" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    expect(instances[0]?.abort).toHaveBeenCalled();

    emitResult(instances[0], "late transcript");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops late transcripts once the composer switched session", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = renderControl(onTranscript);
    fireEvent.click(dictationButton());
    emitStart(instances[0]);

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-2" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    expect(instances[0]?.abort).toHaveBeenCalled();
    emitResult(instances[0], "wrong session");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops a late transcript after switching between two blank drafts in different workspaces", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = renderControl(onTranscript, { sessionId: null });
    fireEvent.click(dictationButton());
    emitStart(instances[0]);

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-b" sessionId={null} lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    emitResult(instances[0], "blank draft of project a");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops a transcript after returning to the same draft (A → B → A)", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = renderControl(onTranscript);
    fireEvent.click(dictationButton());
    emitStart(instances[0]);

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-b" sessionId="session-2" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-1" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    emitResult(instances[0], "transcript from the abandoned project");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("cancels a start that has not reached onstart yet when the draft changes", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    const view = renderControl(onTranscript);
    fireEvent.click(dictationButton());
    expect(instances[0]?.start).toHaveBeenCalledOnce();
    // The permission prompt is still open: no `onstart` event has arrived.

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-2" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );
    expect(instances[0]?.abort).toHaveBeenCalledOnce();

    emitStart(instances[0]);
    emitResult(instances[0], "started after the draft was left");
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("aborts a pending start when it unmounts", () => {
    const instances = stubSpeechRecognition();
    const view = renderControl(vi.fn());
    fireEvent.click(dictationButton());

    view.unmount();
    expect(instances[0]?.abort).toHaveBeenCalled();
  });

  it("ignores queued callbacks from a cancelled operation after a new one starts", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    renderControl(onTranscript);
    const button = dictationButton();

    fireEvent.click(button);
    const cancelled = instances[0];
    fireEvent.click(button);
    expect(cancelled?.abort).toHaveBeenCalledOnce();
    fireEvent.click(button);
    const current = instances[1];
    expect(current?.start).toHaveBeenCalledOnce();
    emitStart(current);
    emitResult(cancelled, "queued old transcript");
    emitEnd(cancelled);
    expect(onTranscript).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(current?.stop).toHaveBeenCalledOnce();
    emitResult(current, "current transcript");
    expect(onTranscript.mock.calls).toEqual([["current transcript"]]);
  });

  it("starts a fresh operation after a normal stop and keeps its transcript", () => {
    const instances = stubSpeechRecognition();
    const onTranscript = vi.fn();
    renderControl(onTranscript);

    const button = dictationButton();
    fireEvent.click(button);
    emitStart(instances[0]);
    fireEvent.click(button);
    emitEnd(instances[0]);

    fireEvent.click(button);
    expect(instances).toHaveLength(2);
    // Astryx aborts the previous recognition before creating the next one.
    expect(instances[0]?.abort).toHaveBeenCalled();

    emitStart(instances[1]);
    emitResult(instances[1], "second attempt");
    expect(onTranscript).toHaveBeenCalledWith("second attempt");
  });
});
