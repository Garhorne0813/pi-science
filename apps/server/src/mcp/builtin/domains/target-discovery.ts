import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const targetDiscovery: BuiltinDomain = {
  connectorId: "mcp_builtin_target_discovery",
  domain: "target_discovery",
  name: "target-discovery",
  displayName: "Target Discovery",
  description: "Search Open Targets entities and retrieve ranked target-disease associations.",
  enabledByDefault: false,
  termsUrl: "https://www.opentargets.org/terms-and-conditions",
  tools: [
    defineTool(
      {
        name: "search_open_targets_entities",
        title: "Search Open Targets",
        description:
          "Search Open Targets entities with controlled entity-type and pagination parameters.",
        catalogDescription:
          "Search Open Targets genes, diseases, drugs, variants, and studies with controlled entity filters.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.openTargetsSearchInput, execute: m.searchOpenTargetsEntities };
      },
    ),
    defineTool(
      {
        name: "get_open_targets_target",
        title: "Get Open Targets Target",
        description:
          "Retrieve target metadata, tractability, and ranked disease associations by Ensembl gene ID.",
        catalogDescription:
          "Retrieve target metadata and ranked disease associations by Ensembl gene ID.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.openTargetsTargetInput, execute: m.getOpenTargetsTarget };
      },
    ),
    defineTool(
      {
        name: "get_open_targets_disease",
        title: "Get Open Targets Disease",
        description: "Retrieve disease metadata, associated targets, and known drugs.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.openTargetsDiseaseInput, execute: m.getOpenTargetsDisease };
      },
    ),
    defineTool(
      {
        name: "get_open_targets_drug",
        title: "Get Open Targets Drug",
        description: "Retrieve drug metadata, mechanisms, and disease indications.",
        catalogDescription: "Retrieve drug metadata, mechanisms, and indications.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.openTargetsDrugInput, execute: m.getOpenTargetsDrug };
      },
    ),
  ],
};
