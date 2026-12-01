import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const cellguide: BuiltinDomain = {
  connectorId: "mcp_builtin_cellguide",
  domain: "cellguide",
  name: "cellguide",
  displayName: "CellGuide",
  description: "Search CELLxGENE CellGuide cell types and retrieve curated metadata.",
  enabledByDefault: false,
  termsUrl: "https://cellxgene.cziscience.com/tos",
  tools: [
    defineTool(
      {
        name: "search_cell_types",
        title: "Search Cell Types",
        description:
          "Search the current CELLxGENE CellGuide snapshot by name, synonym, description, or Cell Ontology ID.",
        catalogDescription:
          "Search CELLxGENE CellGuide names, synonyms, descriptions, and ontology identifiers.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.cellTypeSearchInput, execute: m.searchCellTypes };
      },
    ),
    defineTool(
      {
        name: "get_cell_type",
        title: "Get Cell Type",
        description: "Retrieve CellGuide metadata for a Cell Ontology identifier.",
        catalogDescription: "Retrieve CELLxGENE CellGuide metadata for a Cell Ontology identifier.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.cellTypeInput, execute: m.getCellType };
      },
    ),
    defineTool(
      {
        name: "get_cell_type_markers",
        title: "Get Cell Type Markers",
        description: "Retrieve bounded computational or canonical CellGuide marker genes.",
        catalogDescription: "Retrieve computational or canonical CellGuide marker genes.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.cellGuideMarkersInput, execute: m.getCellGuideMarkers };
      },
    ),
    defineTool(
      {
        name: "get_cell_type_sources",
        title: "Get Cell Type Sources",
        description: "Retrieve CellGuide source collections and publications.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.cellGuideRelatedInput, execute: m.getCellGuideSources };
      },
    ),
    defineTool(
      {
        name: "get_cell_type_tissues",
        title: "Get Cell Type Tissues",
        description: "Retrieve tissues associated with a CellGuide cell type.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.cellGuideRelatedInput, execute: m.getCellGuideTissues };
      },
    ),
  ],
};
