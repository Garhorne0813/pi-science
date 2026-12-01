import { afterEach, describe, expect, it, vi } from "vitest";
import { focusWhenMounted } from "./virtual-focus";

type FrameRequestCallbackLike = (time: number) => void;

function installAnimationFrames() {
  const queue: FrameRequestCallbackLike[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallbackLike) => {
    queue.push(callback);
    return queue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    queue.length = 0;
  });
  return {
    queue,
    flush() {
      const callback = queue.shift();
      callback?.(0);
    },
  };
}

describe("focusWhenMounted", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("waits for the row ref to exist instead of giving up after one frame", () => {
    const frames = installAnimationFrames();
    let mounted = false;
    const focus = vi.fn();

    focusWhenMounted({ isMounted: () => mounted, focus });
    frames.flush();
    frames.flush();
    expect(focus).not.toHaveBeenCalled();

    mounted = true;
    frames.flush();
    expect(focus).toHaveBeenCalledOnce();
    expect(frames.queue).toHaveLength(0);
  });

  it("stops after maxFrames without focusing", () => {
    const frames = installAnimationFrames();
    const focus = vi.fn();

    focusWhenMounted({ isMounted: () => false, focus, maxFrames: 2 });
    frames.flush();
    frames.flush();
    expect(frames.queue).toHaveLength(0);
    expect(focus).not.toHaveBeenCalled();
  });

  it("cancels a pending focus when the target is superseded", () => {
    const frames = installAnimationFrames();
    let mounted = false;
    const focus = vi.fn();

    const cancel = focusWhenMounted({ isMounted: () => mounted, focus });
    frames.flush();
    cancel();
    mounted = true;
    frames.queue.splice(0).forEach((callback) => callback(0));
    expect(focus).not.toHaveBeenCalled();
  });

  it("focuses immediately when animation frames are unavailable", () => {
    vi.stubGlobal("requestAnimationFrame", undefined);
    const focus = vi.fn();
    focusWhenMounted({ isMounted: () => true, focus });
    expect(focus).toHaveBeenCalledOnce();
  });
});
