import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const proteinAnnotation: BuiltinDomain = {
  connectorId: "mcp_builtin_protein_annotation",
  domain: "protein_annotation",
  name: "protein-annotation",
  displayName: "Protein Annotation",
  description: "Query InterPro, STRING interaction networks, and Human Protein Atlas records.",
  enabledByDefault: false,
  termsUrl: "https://www.ebi.ac.uk/interpro/about/license/",
  tools: [
    defineTool(
      {
        name: "search_interpro_entries",
        title: "Search InterPro Entries",
        description:
          "Search InterPro protein families, domains, repeats, sites, and homologous superfamilies with cursor pagination.",
        catalogDescription:
          "Search InterPro families, domains, sites, and other protein signatures.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.interproSearchInput, execute: m.searchInterproEntries };
      },
    ),
    defineTool(
      {
        name: "get_interpro_protein_annotations",
        title: "Get Protein Annotations",
        description: "Retrieve InterPro entries and locations matching a UniProt accession.",
        catalogDescription: "Retrieve InterPro annotations for a UniProt accession.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.interproProteinInput, execute: m.getInterproProteinAnnotations };
      },
    ),
    defineTool(
      {
        name: "get_string_network",
        title: "Get STRING Network",
        description:
          "Retrieve a version-pinned STRING v12 interaction network with species, score, network-type, and expansion controls.",
        catalogDescription: "Retrieve a scored STRING protein-interaction network.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.stringNetworkInput, execute: m.getStringNetwork };
      },
    ),
    defineTool(
      {
        name: "get_human_protein_atlas_gene",
        title: "Get Human Protein Atlas Gene",
        description: "Retrieve a compact or full Human Protein Atlas gene record.",
        catalogDescription: "Retrieve a Human Protein Atlas gene record.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.humanProteinAtlasInput, execute: m.getHumanProteinAtlasGene };
      },
    ),
  ],
};
