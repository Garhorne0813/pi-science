import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const biomart: BuiltinDomain = {
  connectorId: "mcp_builtin_biomart",
  domain: "biomart",
  name: "biomart",
  displayName: "BioMart",
  description: "List and query Ensembl BioMart datasets with explicit attributes and filters.",
  enabledByDefault: false,
  termsUrl: "https://www.ensembl.org/info/about/legal/disclaimer.html",
  tools: [
    defineTool(
      {
        name: "list_biomart_datasets",
        title: "List BioMart Datasets",
        description: "List datasets in an Ensembl BioMart mart.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.biomartDatasetsInput, execute: m.listBiomartDatasets };
      },
    ),
    defineTool(
      {
        name: "query_biomart",
        title: "Query BioMart",
        description:
          "Query Ensembl BioMart with validated dataset, attribute, filter, uniqueness, and row-limit parameters.",
        catalogDescription:
          "Query an Ensembl BioMart dataset using validated attributes and filters.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.biomartQueryInput, execute: m.queryBiomart };
      },
    ),
    defineTool(
      {
        name: "list_biomart_schema",
        title: "List BioMart Schema",
        description: "List attributes or filters accepted by an Ensembl BioMart dataset.",
        catalogDescription: "List available attributes or filters for a BioMart dataset.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.biomartSchemaInput, execute: m.listBiomartSchema };
      },
    ),
  ],
};
