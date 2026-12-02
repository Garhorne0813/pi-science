import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const chembl: BuiltinDomain = {
  connectorId: "mcp_builtin_chembl",
  domain: "chembl",
  name: "chembl",
  displayName: "ChEMBL",
  description: "Search ChEMBL compounds, targets, and measured bioactivities.",
  enabledByDefault: false,
  termsUrl: "https://www.ebi.ac.uk/about/terms-of-use",
  tools: [
    defineTool(
      {
        name: "search_chembl_molecules",
        title: "Search ChEMBL Molecules",
        description:
          "Search ChEMBL molecules with type, development-phase, and pagination filters.",
        catalogDescription:
          "Search ChEMBL compounds with development-phase and molecule-type filters.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.chemblMoleculeSearchInput, execute: m.searchChemblMolecules };
      },
    ),
    defineTool(
      {
        name: "search_chembl_targets",
        title: "Search ChEMBL Targets",
        description: "Search ChEMBL targets with organism, target-type, and pagination filters.",
        catalogDescription: "Search ChEMBL targets with organism and target-type filters.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.chemblTargetSearchInput, execute: m.searchChemblTargets };
      },
    ),
    defineTool(
      {
        name: "search_chembl_activities",
        title: "Search ChEMBL Activities",
        description:
          "Search measured ChEMBL bioactivities for an explicit molecule or target with assay and potency filters.",
        catalogDescription:
          "Search measured ChEMBL bioactivities for an explicit molecule or target.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.chemblActivitySearchInput, execute: m.searchChemblActivities };
      },
    ),
    defineTool(
      {
        name: "get_chembl_mechanisms",
        title: "Get ChEMBL Mechanisms",
        description: "Retrieve mechanisms of action for a ChEMBL molecule.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.chemblMechanismInput, execute: m.getChemblMechanisms };
      },
    ),
  ],
};
