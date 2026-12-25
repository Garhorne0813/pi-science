import type { Panel, SavedBoard } from "@pi-science/contracts/workbench";
import type { LinkMode } from "./hub";

export type WorkbenchView = {
  active: string; maximized: string; hidden: string[];
  selection?: { mode?: LinkMode; chain?: string; hash?: string; pos?: number };
};
const keys = (panel: Panel) => [panel.source, panel.density, panel.mapping].map((source) =>
  source ? [source.path, source.sha256 ?? null] : null);
const pinned = (panel: Panel) => [panel.source, panel.density, panel.mapping].every((source) => !source || !!source.sha256);
export function workbenchViewKey(cwd: string, board: SavedBoard) {
  return "science-view:" + JSON.stringify([cwd, board.id, board.spec.panels.map((panel) =>
    [panel.id, panel.column, panel.anchorSha256, ...keys(panel)])]);
}
export function cameraStorageKey(cwd: string, board: string, panel: Panel) {
  return pinned(panel) ? "science-camera:" + JSON.stringify([cwd, board, panel.id, keys(panel)]) : undefined;
}
export function loadWorkbenchView(cwd: string, board: SavedBoard): WorkbenchView | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(workbenchViewKey(cwd, board)) ?? "null") as WorkbenchView | null;
    if (!saved || typeof saved.active !== "string" || typeof saved.maximized !== "string" || !Array.isArray(saved.hidden)) return;
    const ids = new Set(board.spec.panels.map((panel) => panel.id));
    return {
      active: ids.has(saved.active) ? saved.active : "",
      maximized: ids.has(saved.maximized) ? saved.maximized : "",
      hidden: saved.hidden.filter((id) => ids.has(id)),
      selection: board.spec.panels.every(pinned) ? saved.selection : undefined,
    };
  } catch { return; }
}
export function storeWorkbenchView(cwd: string, board: SavedBoard, state: WorkbenchView) {
  try { localStorage.setItem(workbenchViewKey(cwd, board), JSON.stringify({
    ...state, selection: board.spec.panels.every(pinned) ? state.selection : undefined,
  })); } catch { /* Storage may be unavailable; never block editing. */ }
}
