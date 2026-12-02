import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const structures: BuiltinDomain = {
  connectorId: "mcp_builtin_structures",
  domain: "structures",
  name: "structures-interactions",
  displayName: "Structures & Interactions",
  description:
    "Search public PDB, AlphaFold, EMDB, IntAct, and Complex Portal structure and interaction data.",
  enabledByDefault: false,
  termsUrl: "https://www.rcsb.org/pages/policies",
  tools: [
    defineTool(
      {
        name: "search_pdb_entries",
        title: "Search PDB Entries",
        description: "Run an RCSB PDB full-text search with result type and pagination controls.",
        catalogDescription: "Full-text search of RCSB PDB entries or polymer entities.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.pdbSearchInput, execute: m.searchPdbEntries };
      },
    ),
    defineTool(
      {
        name: "get_pdb_entry",
        title: "Get PDB Entry",
        description: "Retrieve the RCSB core entry record for a four-character PDB identifier.",
        catalogDescription: "Retrieve core RCSB PDB metadata for a PDB entry.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.pdbEntryInput, execute: m.getPdbEntry };
      },
    ),
    defineTool(
      {
        name: "get_alphafold_prediction",
        title: "Get AlphaFold Prediction",
        description:
          "Retrieve AlphaFold DB prediction metadata and structure file URLs for a UniProt accession.",
        catalogDescription: "Retrieve AlphaFold DB prediction metadata for a UniProt accession.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.alphaFoldInput, execute: m.getAlphaFoldPrediction };
      },
    ),
    defineTool(
      {
        name: "search_emdb_entries",
        title: "Search EMDB Entries",
        description: "Search bounded Electron Microscopy Data Bank metadata.",
        catalogDescription: "Search Electron Microscopy Data Bank metadata.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.emdbSearchInput, execute: m.searchEmdbEntries };
      },
    ),
    defineTool(
      {
        name: "get_emdb_entry",
        title: "Get EMDB Entry",
        description: "Retrieve compact EMDB metadata by EMD accession.",
        catalogDescription: "Retrieve an EMDB entry by EMD accession.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.emdbEntryInput, execute: m.getEmdbEntry };
      },
    ),
    defineTool(
      {
        name: "search_intact_interactions",
        title: "Search IntAct Interactions",
        description: "Search molecular interactions with score, species, and pagination controls.",
        catalogDescription:
          "Search experimentally observed molecular interactions with MI-score controls.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.intactSearchInput, execute: m.searchIntactInteractions };
      },
    ),
    defineTool(
      {
        name: "search_complex_portal",
        title: "Search Complex Portal",
        description: "Search curated macromolecular complexes by term or participant.",
        catalogDescription: "Search curated macromolecular complexes by name or participant.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.complexPortalSearchInput, execute: m.searchComplexPortal };
      },
    ),
  ],
};
