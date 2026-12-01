// Focus a row that a virtualized list mounts asynchronously: Virtuoso only
// creates the DOM row after the scroll/range update, so a single
// requestAnimationFrame can run before the ref exists.

export interface FocusWhenMountedOptions {
  isMounted: () => boolean;
  focus: () => void;
  /** Give up after this many frames instead of retrying forever. */
  maxFrames?: number;
}

export function focusWhenMounted({ isMounted, focus, maxFrames = 30 }: FocusWhenMountedOptions): () => void {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
    if (isMounted()) focus();
    return () => {};
  }
  let cancelled = false;
  let frames = 0;
  let handle: number | null = null;
  const run = () => {
    handle = null;
    if (cancelled) return;
    if (isMounted()) {
      cancelled = true;
      focus();
      return;
    }
    frames += 1;
    if (frames >= maxFrames) return;
    handle = window.requestAnimationFrame(run);
  };
  handle = window.requestAnimationFrame(run);
  return () => {
    cancelled = true;
    if (handle !== null) window.cancelAnimationFrame(handle);
    handle = null;
  };
}
