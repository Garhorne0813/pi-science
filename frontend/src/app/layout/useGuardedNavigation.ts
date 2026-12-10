import { useCallback, useLayoutEffect, useRef } from "react";
import { useBlocker, useLocation } from "react-router-dom";
import { blockingGuards, hasBlockingGuard } from "../../lib/navigation-guard";

/** Shell-owned router blocker. React Router supports one blocker at a time, so
 *  this hook is mounted once by the workspace layout; pages register their
 *  conditions with `registerNavigationGuard` instead of calling useBlocker. */
export function useGuardedNavigation() {
  const location = useLocation();
  const locationRef = useRef(location);
  locationRef.current = location;
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    hasBlockingGuard({ current: currentLocation, next: nextLocation }));
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  const resolving = useRef<typeof blocker | null>(null);
  const cancelled = useRef(false);

  const cancel = useCallback(() => {
    cancelled.current = true;
    if (blockerRef.current.state === "blocked") blockerRef.current.reset();
  }, []);

  useLayoutEffect(() => {
    if (blocker.state !== "blocked") {
      resolving.current = null;
      cancelled.current = false;
      return;
    }
    if (resolving.current === blocker) return;
    resolving.current = blocker;
    cancelled.current = false;
    const context = { current: locationRef.current, next: blocker.location };
    void (async () => {
      const guards = blockingGuards(context).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      for (const guard of guards) {
        if (cancelled.current || blockerRef.current.state !== "blocked") return;
        let allowed = false;
        try { allowed = await guard.resolve(context); } catch { allowed = false; }
        if (cancelled.current) return;
        if (!allowed) {
          if (blockerRef.current.state === "blocked") blockerRef.current.reset();
          return;
        }
      }
      if (!cancelled.current && blockerRef.current.state === "blocked") blockerRef.current.proceed();
    })();
  }, [blocker]);

  return { cancel };
}
