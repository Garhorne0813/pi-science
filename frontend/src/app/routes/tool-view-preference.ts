import type { ToolSection } from "./tool-sections";

/** The overview is a first-class view, not a missing selection: clicking
 *  "All research tools" must keep working even when a workspace remembers a
 *  category from an earlier visit. */
export const TOOLS_OVERVIEW_VIEW = "overview";

export type ToolsView = ToolSection | typeof TOOLS_OVERVIEW_VIEW;

const STORAGE_PREFIX = "pi-science.tools.view";

/** Each workspace remembers its own last category; the global hub uses the
 *  same mechanism under a distinct key so project and non-project scope never
 *  leak into each other. */
export function toolsViewKey(cwd: string | null): string {
  return `${STORAGE_PREFIX}:${cwd ?? "global"}`;
}

export function readToolsView(cwd: string | null): string | null {
  try {
    return window.localStorage.getItem(toolsViewKey(cwd));
  } catch {
    return null;
  }
}

export function writeToolsView(cwd: string | null, view: ToolsView): void {
  try {
    window.localStorage.setItem(toolsViewKey(cwd), view);
  } catch {
    // Storage is a convenience only; an unavailable or full store leaves the
    // hub on its explicit URL/overview behavior.
  }
}
