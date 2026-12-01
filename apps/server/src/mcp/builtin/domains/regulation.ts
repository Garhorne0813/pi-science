import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const regulation: BuiltinDomain = {
  connectorId: "mcp_builtin_regulation",
  domain: "regulation",
  name: "regulation",
  displayName: "Regulation",
  description: "Search ENCODE, JASPAR, and UniBind regulatory genomics data.",
  enabledByDefault: false,
  termsUrl: "https://www.encodeproject.org/help/rest-api/",
  tools: [
    defineTool(
      {
        name: "search_encode_records",
        title: "Search ENCODE Records",
        description:
          "Search public ENCODE experiments, biosamples, files, or annotations by status.",
        catalogDescription:
          "Search released ENCODE experiments, biosamples, files, and annotations.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.encodeSearchInput, execute: m.searchEncodeRecords };
      },
    ),
    defineTool(
      {
        name: "get_encode_record",
        title: "Get ENCODE Record",
        description: "Retrieve a public ENCODE object by accession.",
        catalogDescription: "Retrieve a public ENCODE metadata record by accession.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.encodeRecordInput, execute: m.getEncodeRecord };
      },
    ),
    defineTool(
      {
        name: "search_jaspar_matrices",
        title: "Search JASPAR Matrices",
        description:
          "Search JASPAR transcription-factor profiles with collection, taxonomy, ordering, and pagination controls.",
        catalogDescription: "Search JASPAR transcription-factor binding profiles.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.jasparSearchInput, execute: m.searchJasparMatrices };
      },
    ),
    defineTool(
      {
        name: "search_unibind_datasets",
        title: "Search UniBind Datasets",
        description:
          "Search UniBind transcription-factor binding datasets with controlled filters.",
        catalogDescription: "Search UniBind transcription-factor binding datasets.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.unibindSearchInput, execute: m.searchUnibindDatasets };
      },
    ),
    defineTool(
      {
        name: "get_unibind_dataset",
        title: "Get UniBind Dataset",
        description: "Retrieve a UniBind dataset and its prediction-model metadata.",
        catalogDescription: "Retrieve a UniBind dataset and its prediction models.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.unibindDatasetInput, execute: m.getUnibindDataset };
      },
    ),
  ],
};
