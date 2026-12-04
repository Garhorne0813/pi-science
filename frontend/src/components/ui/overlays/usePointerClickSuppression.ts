import { useCallback, useEffect, useRef } from "react";

/**
 * Suppresses the single follow-up `click` that arrives after a `pointerdown`
 * on an already-open `popover="auto"` trigger (whose light-dismiss closes the
 * popover on pointerdown before click fires). Scoped strictly to that pointer
 * interaction so `pointercancel` or dragging off the trigger never leaves a
 * stale suppression flag that swallows the next real click.
 */
export function usePointerClickSuppression() {
  const suppressedKeyRef = useRef<string | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const clear = useCallback(() => {
    suppressedKeyRef.current = null;
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  useEffect(() => clear, [clear]);

  const arm = useCallback((key: string, pointerId?: number) => {
    clear();
    suppressedKeyRef.current = key;
    let clearTimer: number | null = null;
    const onCancel = (event: PointerEvent) => {
      if (pointerId !== undefined && event.pointerId !== pointerId) return;
      clear();
    };
    const onUp = (event: PointerEvent) => {
      if (pointerId !== undefined && event.pointerId !== pointerId) return;
      window.removeEventListener("pointerup", onUp, { capture: true });
      window.removeEventListener("pointercancel", onCancel, { capture: true });
      // A genuine click dispatches immediately after pointerup; if the pointer
      // dragged away no click fires, so clear on the next macrotask.
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(clear, 0);
    };
    window.addEventListener("pointerup", onUp, { capture: true });
    window.addEventListener("pointercancel", onCancel, { capture: true });
    cleanupRef.current = () => {
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      window.removeEventListener("pointerup", onUp, { capture: true });
      window.removeEventListener("pointercancel", onCancel, { capture: true });
    };
  }, [clear]);

  const consume = useCallback((key: string): boolean => {
    if (suppressedKeyRef.current !== key) return false;
    clear();
    return true;
  }, [clear]);

  return { arm, consume, clear };
}
