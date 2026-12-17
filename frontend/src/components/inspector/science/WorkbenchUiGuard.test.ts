import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

const shellFiles = {
  "Workbench.tsx": read("./Workbench.tsx"),
  "MsaView.tsx": read("./MsaView.tsx"),
  "LinkedTable.tsx": read("./LinkedTable.tsx"),
  "LinkControls.tsx": read("./LinkControls.tsx"),
  "../../../app/routes/WorkbenchPage.tsx": read("../../../app/routes/WorkbenchPage.tsx"),
  "MoleculeView.tsx": read("../MoleculeView.tsx"),
};

describe("workbench UI guardrails", () => {
  it("uses Astryx subpath imports instead of the package barrel", () => {
    for (const [name, source] of Object.entries(shellFiles)) {
      expect(source, name).not.toMatch(/from\s+["']@astryxdesign\/core["']/);
    }
    expect(shellFiles["Workbench.tsx"]).toContain('@astryxdesign/core/Drawer');
    expect(shellFiles["Workbench.tsx"]).toContain('@astryxdesign/core/ToggleButton');
    expect(shellFiles["MsaView.tsx"]).toContain('@astryxdesign/core/Button');
    expect(shellFiles["MoleculeView.tsx"]).toContain('@astryxdesign/core/ToggleButton');
  });

  it("keeps raw native controls to the documented virtualized table row exception", () => {
    const allowed = new Map<string, number>([["LinkedTable.tsx", 1]]);
    for (const [name, source] of Object.entries(shellFiles)) {
      const matches = source.match(/<(button|input|select|textarea)\b/g) ?? [];
      expect(matches.length, name).toBe(allowed.get(name) ?? 0);
    }
  });

  it("uses the shared settings drawer and compact mode controls", () => {
    const workbench = shellFiles["Workbench.tsx"];
    expect(workbench).toContain("<Drawer");
    expect(workbench).toContain("<DrawerHeader");
    expect(workbench).toContain("wideToolbar");
    expect(workbench).toContain("hasMolecule");
    expect(shellFiles["LinkControls.tsx"]).toContain("<ToggleButtonGroup");
    expect(shellFiles["LinkControls.tsx"]).toContain("<SettingsSelectMenu");
  });
});
