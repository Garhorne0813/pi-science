import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const chemistry: BuiltinDomain = {
  connectorId: "mcp_builtin_chemistry",
  domain: "chemistry",
  name: "chemistry",
  displayName: "Chemistry",
  description: "Query PubChem, ChEBI, BindingDB, and Rhea chemical and biochemical data.",
  enabledByDefault: false,
  termsUrl: "https://www.ncbi.nlm.nih.gov/home/about/policies/",
  tools: [
    defineTool(
      {
        name: "search_pubchem_compounds",
        title: "Search PubChem Compounds",
        description:
          "Resolve a chemical name to PubChem compound identifiers and physicochemical properties.",
        catalogDescription: "Resolve a chemical name to PubChem compound properties.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.pubchemSearchInput, execute: m.searchPubchemCompounds };
      },
    ),
    defineTool(
      {
        name: "get_pubchem_compound",
        title: "Get PubChem Compound",
        description: "Retrieve physicochemical properties and bounded synonyms for a PubChem CID.",
        catalogDescription: "Retrieve PubChem properties and synonyms for a CID.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.pubchemCompoundInput, execute: m.getPubchemCompound };
      },
    ),
    defineTool(
      {
        name: "search_chebi_entities",
        title: "Search ChEBI Entities",
        description: "Search ChEBI chemical entities with page and result-size controls.",
        catalogDescription: "Search ChEBI names, identifiers, formulae, and structures.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.chebiSearchInput, execute: m.searchChebiEntities };
      },
    ),
    defineTool(
      {
        name: "get_bindingdb_ligands",
        title: "Get BindingDB Ligands",
        description: "Retrieve bounded measured ligands for a UniProt target.",
        catalogDescription: "Retrieve measured ligands for a UniProt target.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.bindingDbLigandsInput, execute: m.getBindingDbLigands };
      },
    ),
    defineTool(
      {
        name: "get_bindingdb_targets",
        title: "Get BindingDB Targets",
        description: "Retrieve bounded targets for compounds similar to a SMILES query.",
        catalogDescription: "Retrieve targets for compounds similar to a SMILES query.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.bindingDbTargetsInput, execute: m.getBindingDbTargets };
      },
    ),
    defineTool(
      {
        name: "search_rhea_reactions",
        title: "Search Rhea Reactions",
        description:
          "Search curated biochemical reactions by text, ChEBI identifier, or EC number.",
        catalogDescription: "Search curated biochemical reactions by text, ChEBI, or EC number.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.rheaSearchInput, execute: m.searchRheaReactions };
      },
    ),
    defineTool(
      {
        name: "get_rhea_reaction",
        title: "Get Rhea Reaction",
        description: "Retrieve a curated Rhea reaction by accession.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.rheaEntryInput, execute: m.getRheaReaction };
      },
    ),
  ],
};
