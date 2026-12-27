import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { matchPath } from "react-router-dom";
import { registerNavigationGuard } from "../../lib/navigation-guard";
import { useUiStore } from "../../lib/ui";

type InspectorState = ReturnType<typeof useUiStore.getState>;

function workspaceForPath(pathname: string) {
  const cwd = matchPath({ path: "/workspace/:cwd", end: false }, pathname)?.params.cwd;
  return cwd ? decodeURIComponent(cwd) : null;
}

export function useInspectorWorkspaceExit(
  inspectorTabs: InspectorState["inspectorTabs"],
  inspectorCloseRequest: InspectorState["inspectorCloseRequest"],
) {
  const inspectorResolution = useRef<((allowed: boolean) => void) | null>(null);

  const settle = useCallback((allowed: boolean) => {
    const resolve = inspectorResolution.current;
    inspectorResolution.current = null;
    resolve?.(allowed);
  }, []);

  useEffect(
    () =>
      registerNavigationGuard({
        id: "inspector-workspace-exit",
        order: 100,
        shouldBlock: ({ current, next }) => {
          const { inspectorTabs, inspectorOpen, inspectorMaximized } = useUiStore.getState();
          return (
            (inspectorTabs.length > 0 || inspectorOpen || inspectorMaximized) &&
            workspaceForPath(current.pathname) !== workspaceForPath(next.pathname)
          );
        },
        resolve: () =>
          new Promise<boolean>((resolve) => {
            inspectorResolution.current = resolve;
            useUiStore.getState().closeInspector();
            const state = useUiStore.getState();
            if (state.inspectorTabs.length === 0 && !state.inspectorCloseRequest) {
              settle(true);
            }
          }),
      }),
    [settle],
  );

  // A save already in flight keeps its original targets until it settles.
  useLayoutEffect(() => {
    if (!inspectorResolution.current) return;
    const { inspectorTabs, inspectorCloseRequest, closeInspector } = useUiStore.getState();
    if (inspectorTabs.length === 0 && !inspectorCloseRequest) {
      settle(true);
      return;
    }
    // A save or discard can remove some tabs and clear the request; keep
    // asking about the rest instead of leaving the navigation blocked forever.
    if (inspectorTabs.length > 0 && !inspectorCloseRequest) closeInspector();
  }, [inspectorTabs, inspectorCloseRequest, settle]);

  return useCallback(() => settle(false), [settle]);
}
