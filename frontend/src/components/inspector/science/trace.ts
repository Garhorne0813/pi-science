export type TraceEvent = Record<string, unknown>;

/** Dev-only diagnostic channel for the workbench linkage harness.
 *  Enable with localStorage.setItem("wbTrace", "1"); events go to window.__wbTrace. */
export function trace(event: TraceEvent) {
  if (!import.meta.env.DEV || typeof window === "undefined") return;
  try {
    if (window.localStorage.getItem("wbTrace") !== "1") return;
  } catch {
    return;
  }
  const target = window as Window & { __wbTrace?: TraceEvent[] };
  (target.__wbTrace ??= []).push({ t: Math.round(performance.now() * 10) / 10, ...event });
}
