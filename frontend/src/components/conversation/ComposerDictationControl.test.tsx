import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useChatDictation, useSpeechRecognition } from "@astryxdesign/core/Chat";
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface TrackedMediaTrack {
  id: string;
  readyState: "live" | "ended";
  stop: ReturnType<typeof vi.fn>;
}

interface TrackedMediaStream {
  id: string;
  tracks: TrackedMediaTrack[];
  getTracks: () => TrackedMediaTrack[];
}

interface TrackedMediaRequest {
  deferred: Deferred<TrackedMediaStream>;
  stream: TrackedMediaStream;
}

interface TrackedAudioSource {
  stream: TrackedMediaStream;
  connected: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

class TrackedAudioContext {
  state: AudioContextState = "running";
  currentTime = 0;
  destination = {};
  readonly sources: TrackedAudioSource[] = [];
  readonly close = vi.fn(() => {
    this.state = "closed";
    return Promise.resolve();
  });
  readonly resume = vi.fn(() => {
    if (this.state === "suspended") this.state = "running";
    return Promise.resolve();
  });
  readonly createMediaStreamSource = vi.fn((stream: TrackedMediaStream) => {
    const source: TrackedAudioSource = {
      stream,
      connected: false,
      connect: vi.fn(() => {
        source.connected = true;
      }),
      disconnect: vi.fn(() => {
        source.connected = false;
      }),
    };
    this.sources.push(source);
    return source;
  });
  readonly createAnalyser = vi.fn(() => ({
    fftSize: 256,
    smoothingTimeConstant: 0.5,
    frequencyBinCount: 128,
    getByteFrequencyData: vi.fn((arr: Uint8Array) => {
      arr.fill(64);
    }),
    disconnect: vi.fn(),
  }));
}

function setupAudioLifecycleHarness(options: { throwOnCreateSource?: boolean } = {}) {
  const originalMediaDevicesDesc = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const requests: TrackedMediaRequest[] = [];
  const audioContexts: TrackedAudioContext[] = [];
  const pendingRafs = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let nextStreamId = 1;

  const getUserMedia = vi.fn(() => {
    const id = nextStreamId++;
    const deferred = createDeferred<TrackedMediaStream>();
    const track: TrackedMediaTrack = {
      id: `track-${id}`,
      readyState: "live",
      stop: vi.fn(() => {
        track.readyState = "ended";
      }),
    };
    const stream: TrackedMediaStream = {
      id: `stream-${id}`,
      tracks: [track],
      getTracks: () => [track],
    };
    requests.push({ deferred, stream });
    return deferred.promise;
  });

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });

  class RecordingAudioContext extends TrackedAudioContext {
    constructor() {
      super();
      if (options.throwOnCreateSource) {
        this.createMediaStreamSource.mockImplementation(() => {
          throw new Error("AudioContext source creation failed");
        });
      }
      audioContexts.push(this);
    }
  }

  vi.stubGlobal("AudioContext", RecordingAudioContext);
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      pendingRafs.delete(id);
    }),
  );

  const resolveRequests = async (targets: TrackedMediaRequest[]) => {
    await act(async () => {
      for (const req of targets) {
        req.deferred.resolve(req.stream);
      }
      // Flush microtask chains (getUserMedia -> createVolumeAnalyser -> .then)
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const flushRafFrame = () => {
    const entries = Array.from(pendingRafs.entries());
    pendingRafs.clear();
    act(() => {
      for (const [, cb] of entries) {
        cb(performance.now());
      }
    });
  };

  const liveTracks = (subset: TrackedMediaRequest[] = requests) =>
    subset.flatMap((req) => req.stream.tracks).filter((track) => track.readyState === "live");

  const openAudioContexts = () => audioContexts.filter((ctx) => ctx.state !== "closed");
  const connectedSources = () => audioContexts.flatMap((ctx) => ctx.sources).filter((src) => src.connected);

  const restore = () => {
    if (originalMediaDevicesDesc) {
      Object.defineProperty(navigator, "mediaDevices", originalMediaDevicesDesc);
    } else {
      Reflect.deleteProperty(navigator, "mediaDevices");
    }
  };

  return {
    getUserMedia,
    requests,
    audioContexts,
    pendingRafs,
    resolveRequests,
    flushRafFrame,
    liveTracks,
    openAudioContexts,
    connectedSources,
    restore,
  };
}

describe("ComposerDictationControl audio resource lifecycle (R29)", () => {
  let restoreHarness: (() => void) | null = null;

  afterEach(() => {
    cleanup();
    restoreHarness?.();
    restoreHarness = null;
    vi.unstubAllGlobals();
  });

  it("releases all tracks, AudioContexts, audio sources, and rAFs when cancelled while getUserMedia is pending", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const onTranscript = vi.fn();
    const view = renderControl(onTranscript);
    fireEvent.click(dictationButton());
    emitStart(instances[0]);
    expect(harness.requests.length).toBeGreaterThanOrEqual(1);

    // Cancel via disabling the composer before getUserMedia resolves.
    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl disabled workspaceCwd="/proj-a" sessionId="session-1" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    await harness.resolveRequests(harness.requests);

    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
    expect(harness.audioContexts).toHaveLength(0);
  });

  it("releases all tracks, AudioContexts, audio sources, and rAFs when unmounted while getUserMedia is pending", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const view = renderControl(vi.fn());
    fireEvent.click(dictationButton());
    emitStart(instances[0]);
    expect(harness.requests.length).toBeGreaterThanOrEqual(1);

    view.unmount();

    await harness.resolveRequests(harness.requests);

    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
    expect(harness.audioContexts).toHaveLength(0);
  });

  it("releases all tracks, AudioContexts, audio sources, and rAFs when recognition ends while getUserMedia is pending", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    renderControl(vi.fn());
    const button = dictationButton();
    fireEvent.click(button);
    emitStart(instances[0]);
    expect(harness.requests.length).toBeGreaterThanOrEqual(1);

    // Normal stop and onend before getUserMedia resolves.
    fireEvent.click(button);
    emitEnd(instances[0]);

    await harness.resolveRequests(harness.requests);

    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
    expect(harness.audioContexts).toHaveLength(0);
  });

  it("discards stale out-of-order getUserMedia resolutions after rapid restart without leaking active session or extra rAF loops", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    renderControl(vi.fn());
    const button = dictationButton();

    // Attempt 1 starts; keep its getUserMedia requests pending.
    fireEvent.click(button);
    emitStart(instances[0]);
    const attempt1Requests = [...harness.requests];
    expect(attempt1Requests.length).toBeGreaterThanOrEqual(1);

    // Stop attempt 1, end it, and immediately start attempt 2.
    fireEvent.click(button);
    emitEnd(instances[0]);
    fireEvent.click(button);
    emitStart(instances[1]);
    const attempt2Requests = harness.requests.slice(attempt1Requests.length);
    expect(attempt2Requests.length).toBeGreaterThanOrEqual(1);

    // Attempt 2 resolves first and starts polling.
    await harness.resolveRequests(attempt2Requests);
    const activeRafCountAfterAttempt2 = harness.pendingRafs.size;
    expect(activeRafCountAfterAttempt2).toBeGreaterThanOrEqual(1);
    expect(harness.liveTracks(attempt2Requests).length).toBe(attempt2Requests.length);
    harness.flushRafFrame();
    expect(harness.pendingRafs.size).toBe(activeRafCountAfterAttempt2);

    // Now stale attempt 1 resolves late: it must immediately stop its tracks,
    // must NOT clobber attempt 2, and must NOT double the active rAF count.
    await harness.resolveRequests(attempt1Requests);
    expect(harness.liveTracks(attempt1Requests)).toHaveLength(0);
    expect(harness.liveTracks(attempt2Requests).length).toBe(attempt2Requests.length);
    expect(harness.pendingRafs.size).toBe(activeRafCountAfterAttempt2);

    // Ending attempt 2 releases every remaining resource completely.
    fireEvent.click(button);
    emitEnd(instances[1]);

    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("discards attempt 1 even when attempt 1 resolves before attempt 2 after rapid abort-and-restart", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const onTranscript = vi.fn();
    const view = renderControl(onTranscript);
    const button = dictationButton();

    // Attempt 1 starts, then session switches (aborts attempt 1 while getUserMedia is pending).
    fireEvent.click(button);
    emitStart(instances[0]);
    const attempt1Requests = [...harness.requests];

    view.rerender(
      <AstryxTestWrapper>
        <ComposerDictationControl workspaceCwd="/proj-a" sessionId="session-2" lang="en-US" onTranscript={onTranscript} />
      </AstryxTestWrapper>,
    );

    // Attempt 2 starts in the new session while attempt 1's getUserMedia is still unresolved.
    fireEvent.click(dictationButton());
    emitStart(instances[1]);
    const attempt2Requests = harness.requests.slice(attempt1Requests.length);

    // Attempt 1 resolves BEFORE attempt 2 resolves — must be rejected as stale!
    await harness.resolveRequests(attempt1Requests);
    expect(harness.liveTracks(attempt1Requests)).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);

    // Attempt 2 resolves and polls normally, then unmounting cleans everything.
    await harness.resolveRequests(attempt2Requests);
    expect(harness.liveTracks(attempt2Requests).length).toBe(attempt2Requests.length);
    harness.flushRafFrame();

    view.unmount();
    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("releases all tracks, internally owned AudioContexts, sources, and rAFs after a normal active session stops", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    renderControl(vi.fn());
    const button = dictationButton();
    fireEvent.click(button);
    emitStart(instances[0]);

    await harness.resolveRequests(harness.requests);
    expect(harness.liveTracks().length).toBe(harness.requests.length);
    expect(harness.audioContexts.length).toBeGreaterThanOrEqual(1);
    expect(harness.openAudioContexts().length).toBeGreaterThanOrEqual(1);
    expect(harness.pendingRafs.size).toBeGreaterThanOrEqual(1);
    harness.flushRafFrame();
    harness.flushRafFrame();

    fireEvent.click(button);
    emitEnd(instances[0]);

    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("stops acquired MediaStream tracks and closes owned AudioContext if audio graph setup throws", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness({ throwOnCreateSource: true });
    restoreHarness = harness.restore;

    const onTranscript = vi.fn();
    renderControl(onTranscript);
    fireEvent.click(dictationButton());
    emitStart(instances[0]);

    await harness.resolveRequests(harness.requests);

    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.connectedSources()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);

    // Dictation transcript delivery still functions without crashing.
    emitResult(instances[0], "still transcribed");
    expect(onTranscript).toHaveBeenCalledWith("still transcribed");
  });

  it("does not close an externally supplied AudioContext on stop or unmount", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const externalCtx = new TrackedAudioContext();
    const { result, unmount } = renderHook(
      () => useChatDictation({ audioContext: externalCtx as unknown as AudioContext }),
      {
        wrapper: ({ children }) => <AstryxTestWrapper>{children}</AstryxTestWrapper>,
      },
    );

    act(() => {
      result.current.start();
    });
    emitStart(instances[0]);
    await harness.resolveRequests(harness.requests);
    expect(externalCtx.sources.length).toBeGreaterThanOrEqual(1);

    act(() => {
      result.current.abort();
    });
    unmount();

    // External context remains owned by the caller (not closed), while all tracks,
    // audio sources, rAFs, and any internal contexts are cleaned up.
    expect(externalCtx.close).not.toHaveBeenCalled();
    expect(externalCtx.state).toBe("running");
    expect(externalCtx.sources.every((src) => !src.connected)).toBe(true);
    expect(harness.audioContexts).toHaveLength(0);
    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("cancels pending getUserMedia when start() is invoked again directly without prior abort or onend", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const { result, unmount } = renderHook(() => useChatDictation(), {
      wrapper: ({ children }) => <AstryxTestWrapper>{children}</AstryxTestWrapper>,
    });

    act(() => {
      result.current.start();
    });
    emitStart(instances[0]);
    const attempt1Requests = [...harness.requests];
    expect(attempt1Requests.length).toBeGreaterThanOrEqual(1);

    // Invoke start() directly a second time before attempt 1's getUserMedia resolves
    // and before recognition #2 emits onstart.
    act(() => {
      result.current.start();
    });

    // Attempt 1 resolves while attempt 2 hasn't even emitted onstart yet.
    await harness.resolveRequests(attempt1Requests);
    expect(harness.liveTracks(attempt1Requests)).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);

    unmount();
    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("opens only one microphone stream, AudioContext, and rAF loop per dictation session (S3.2)", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    renderControl(vi.fn());
    const button = dictationButton();
    fireEvent.click(button);
    emitStart(instances[0]);

    // useChatDictation owns the sole analyser; inner useSpeechRecognition must not open a duplicate.
    expect(harness.getUserMedia).toHaveBeenCalledTimes(1);
    expect(harness.requests).toHaveLength(1);

    await harness.resolveRequests(harness.requests);
    expect(harness.audioContexts).toHaveLength(1);
    expect(harness.liveTracks()).toHaveLength(1);
    expect(harness.pendingRafs.size).toBe(1);

    // Equalizer bars remain active and reactive across polling frames.
    harness.flushRafFrame();
    expect(harness.pendingRafs.size).toBe(1);

    fireEvent.click(button);
    emitEnd(instances[0]);
    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("preserves default single-analyser lifecycle for direct useSpeechRecognition callers", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const { result, unmount } = renderHook(() => useSpeechRecognition(), {
      wrapper: ({ children }) => <AstryxTestWrapper>{children}</AstryxTestWrapper>,
    });

    act(() => {
      result.current.start();
    });
    emitStart(instances[0]);
    expect(harness.getUserMedia).toHaveBeenCalledTimes(1);

    await harness.resolveRequests(harness.requests);
    expect(harness.audioContexts).toHaveLength(1);
    expect(harness.liveTracks()).toHaveLength(1);
    expect(harness.pendingRafs.size).toBe(1);

    unmount();
    expect(harness.liveTracks()).toHaveLength(0);
    expect(harness.openAudioContexts()).toHaveLength(0);
    expect(harness.pendingRafs.size).toBe(0);
  });

  it("disconnects partially created nodes on an external AudioContext without closing it and handles resume() rejection", async () => {
    const instances = stubSpeechRecognition();
    const harness = setupAudioLifecycleHarness();
    restoreHarness = harness.restore;

    const externalCtx = new TrackedAudioContext();
    externalCtx.state = "suspended";
    externalCtx.resume.mockImplementation(() => Promise.reject(new Error("Autoplay blocked")));
    const createdAnalysers: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
    const baseCreateAnalyserImpl = externalCtx.createAnalyser.getMockImplementation()!;
    externalCtx.createAnalyser.mockImplementation(() => {
      const node = baseCreateAnalyserImpl();
      createdAnalysers.push(node);
      return node;
    });
    const baseCreateSourceImpl = externalCtx.createMediaStreamSource.getMockImplementation()!;
    externalCtx.createMediaStreamSource.mockImplementation((stream: TrackedMediaStream) => {
      const source = baseCreateSourceImpl(stream);
      source.connect.mockImplementation(() => {
        throw new Error("Partial graph connect failure");
      });
      return source;
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const { result, unmount } = renderHook(
        () => useChatDictation({ audioContext: externalCtx as unknown as AudioContext }),
        {
          wrapper: ({ children }) => <AstryxTestWrapper>{children}</AstryxTestWrapper>,
        },
      );

      act(() => {
        result.current.start();
      });
      emitStart(instances[0]);
      await harness.resolveRequests(harness.requests);
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Partially created source and analyser must be explicitly disconnected,
      // stream tracks stopped, external AudioContext left open (caller-owned),
      // and rejected resume() swallowed cleanly with zero unhandled rejections.
      expect(externalCtx.sources).toHaveLength(1);
      expect(externalCtx.sources[0].disconnect).toHaveBeenCalledOnce();
      expect(createdAnalysers).toHaveLength(1);
      expect(createdAnalysers[0].disconnect).toHaveBeenCalledOnce();
      expect(externalCtx.close).not.toHaveBeenCalled();
      expect(externalCtx.state).toBe("suspended");
      expect(harness.liveTracks()).toHaveLength(0);
      expect(harness.pendingRafs.size).toBe(0);
      expect(unhandledRejections).toHaveLength(0);

      unmount();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
