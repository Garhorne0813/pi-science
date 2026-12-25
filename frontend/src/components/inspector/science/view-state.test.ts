// @vitest-environment jsdom
import { expect, it } from "vitest";
import type { SavedBoard } from "@pi-science/contracts/workbench";
import { cameraStorageKey, loadWorkbenchView, storeWorkbenchView } from "./view-state";

it("restores pinned input context but not state from changed structure bytes", () => {
  const board: SavedBoard = {
    id: "14a567ae-0e18-46f9-831e-3460e012fc23", revision: 1,
    spec: { title: "board", template: "auto", panels: [
      { id: "ab656f37-9e4b-4d97-83e0-9985d2c8960a", viewerId: "science.molecule", settingsVersion: 1,
        source: { path: "model.pdb", sha256: "a".repeat(64), binding: "snapshot" } },
    ] },
  };
  const panel = board.spec.panels[0]!;
  const state = { active: panel.id, maximized: "", hidden: [], selection: { pos: 219, chain: "A", hash: "a".repeat(64) } };
  storeWorkbenchView("project", board, state);
  expect(loadWorkbenchView("project", { ...board, revision: 2 })).toEqual(state);
  const camera = cameraStorageKey("project", board.id, panel);
  panel.source.sha256 = "b".repeat(64);
  expect(loadWorkbenchView("project", board)).toBeUndefined();
  expect(cameraStorageKey("project", board.id, panel)).not.toBe(camera);
  panel.source = { path: "model.pdb", binding: "live" };
  expect(cameraStorageKey("project", board.id, panel)).toBeUndefined();
  localStorage.clear();
});
