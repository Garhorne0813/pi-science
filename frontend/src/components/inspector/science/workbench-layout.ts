import type { Panel, Workbench } from "@pi-science/contracts/workbench";

export function workbenchLayout(
  panels: readonly Panel[],
  template: Workbench["template"],
  {
    hiddenPanels,
    active,
    maximized,
    narrow,
  }: {
    hiddenPanels: ReadonlySet<string>;
    active: string;
    maximized: string;
    narrow: boolean;
  },
) {
  const shownPanels = panels.filter((p) => !hiddenPanels.has(p.id));
  const tabs =
    (narrow && shownPanels.length > 2) ||
    template === "single" ||
    shownPanels.some((p) => p.id === maximized);
  const selected = shownPanels.some((p) => p.id === active) ? active : shownPanels[0]?.id;
  const capacity =
    template === "rows-2" || template === "cols-2" ? 2 : template.startsWith("main-") ? 3 : 4;
  const start = tabs
    ? 0
    : Math.floor(
        Math.max(
          0,
          shownPanels.findIndex((p) => p.id === selected),
        ) / capacity,
      ) * capacity;
  const visible = Math.max(0, Math.min(capacity, shownPanels.length - start));
  const rows = narrow || template === "rows-2";
  const cols = visible < 2 || tabs || visible === 0 ? 1 : visible >= 3 ? 2 : rows ? 1 : 2;
  const count = tabs ? 1 : visible >= 3 ? 2 : Math.max(1, visible / cols);
  return { shownPanels, tabs, selected, capacity, start, visible, cols, count };
}

export function workbenchTracks(count: number, ratio = 0.5) {
  return count === 1 ? "minmax(0,1fr)" : `minmax(0,${ratio}fr) minmax(0,${1 - ratio}fr)`;
}
