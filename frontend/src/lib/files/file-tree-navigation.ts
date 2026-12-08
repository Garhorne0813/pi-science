import { useUiStore } from "../ui/store";

let navigateToFileTree: ((url: string) => void) | undefined;

export function setFileTreeNavigator(navigate: (url: string) => void) {
  navigateToFileTree = navigate;
}

/** Navigate from non-route UI (preview panes and chat cards) while retaining
 * the in-memory reveal request consumed by the Files page. */
export function revealWorkspaceFile(cwd: string, path: string): void {
  useUiStore.getState().revealInFileTree(cwd, path);
  if (typeof window === "undefined") return;
  const url = `/workspace/${encodeURIComponent(cwd)}/files`;
  if (navigateToFileTree) {
    if (window.location.pathname !== url) navigateToFileTree(url);
    return;
  }
  if (window.location.pathname !== url) window.history.pushState(window.history.state, "", url);
  window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
}
