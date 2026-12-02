import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const genesOntologies: BuiltinDomain = {
  connectorId: "mcp_builtin_genes_ontologies",
  domain: "genes_ontologies",
  name: "genes-ontologies",
  displayName: "Genes & Ontologies",
  description: "Resolve genes and query OLS, QuickGO, and Reactome knowledge services.",
  enabledByDefault: false,
  termsUrl: "https://www.ebi.ac.uk/about/terms-of-use",
  tools: [
    defineTool(
      {
        name: "query_mygene",
        title: "Query MyGene",
        description: "Search MyGene.info with species, return-field, and pagination controls.",
        catalogDescription: "Resolve gene symbols and identifiers through MyGene.info.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.myGeneInput, execute: m.queryMyGene };
      },
    ),
    defineTool(
      {
        name: "search_ontology_terms",
        title: "Search Ontology Terms",
        description:
          "Search EBI OLS terms with ontology, exact-match, obsolete-term, and pagination controls.",
        catalogDescription: "Search EBI OLS ontology terms with ontology and exact-match controls.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.ontologySearchInput, execute: m.searchOntologyTerms };
      },
    ),
    defineTool(
      {
        name: "map_reactome_pathways",
        title: "Map Reactome Pathways",
        description: "Map a UniProt accession to Reactome pathways for a species.",
        catalogDescription: "Find Reactome pathways associated with a UniProt identifier.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.reactomePathwayInput, execute: m.mapReactomePathways };
      },
    ),
    defineTool(
      {
        name: "get_ontology_term",
        title: "Get Ontology Term",
        description: "Retrieve an OLS term and optionally its direct children.",
        catalogDescription: "Retrieve an OLS ontology term and optionally its direct children.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.ontologyTermInput, execute: m.getOntologyTerm };
      },
    ),
    defineTool(
      {
        name: "get_go_annotations",
        title: "Get GO Annotations",
        description: "Retrieve bounded QuickGO annotations for a gene product.",
        catalogDescription: "Retrieve QuickGO annotations for a gene product.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.quickGoAnnotationsInput, execute: m.getQuickGoAnnotations };
      },
    ),
  ],
};
