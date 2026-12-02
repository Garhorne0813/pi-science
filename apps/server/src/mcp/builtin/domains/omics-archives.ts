import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const omicsArchives: BuiltinDomain = {
  connectorId: "mcp_builtin_omics_archives",
  domain: "omics_archives",
  name: "omics-archives",
  displayName: "Omics Archives",
  description: "Search GEO, PRIDE, MGnify, ArrayExpress, and MetaboLights study metadata.",
  enabledByDefault: false,
  termsUrl: "https://www.ebi.ac.uk/about/terms-of-use",
  tools: [
    defineTool(
      {
        name: "search_geo_datasets",
        title: "Search GEO Datasets",
        description: "Search NCBI GEO DataSets with relevance/date sorting and pagination.",
        catalogDescription: "Search NCBI GEO DataSets metadata.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.geoSearchInput, execute: m.searchGeoDatasets };
      },
    ),
    defineTool(
      {
        name: "search_pride_projects",
        title: "Search PRIDE Projects",
        description: "Search public PRIDE Archive proteomics projects with pagination.",
        catalogDescription: "Search public PRIDE proteomics projects.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.prideSearchInput, execute: m.searchPrideProjects };
      },
    ),
    defineTool(
      {
        name: "search_mgnify_studies",
        title: "Search MGnify Studies",
        description: "Search public MGnify metagenomics studies with pagination.",
        catalogDescription: "Search public MGnify metagenomics studies.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.mgnifySearchInput, execute: m.searchMgnifyStudies };
      },
    ),
    defineTool(
      {
        name: "search_arrayexpress",
        title: "Search ArrayExpress",
        description: "Search the ArrayExpress collection through the current BioStudies API.",
        catalogDescription: "Search the ArrayExpress collection in BioStudies.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.arrayExpressSearchInput, execute: m.searchArrayExpress };
      },
    ),
    defineTool(
      {
        name: "get_arrayexpress_study",
        title: "Get ArrayExpress Study",
        description: "Retrieve a public ArrayExpress record from BioStudies.",
        catalogDescription: "Retrieve a public ArrayExpress BioStudies record.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.arrayExpressStudyInput, execute: m.getArrayExpressStudy };
      },
    ),
    defineTool(
      {
        name: "list_metabolights_studies",
        title: "List MetaboLights Studies",
        description:
          "List and locally filter public MetaboLights accessions with bounded pagination.",
        catalogDescription: "List and filter public MetaboLights study accessions.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.metabolightsListInput, execute: m.listMetabolightsStudies };
      },
    ),
    defineTool(
      {
        name: "get_metabolights_study",
        title: "Get MetaboLights Study",
        description: "Retrieve compact public MetaboLights study metadata.",
        catalogDescription: "Retrieve public MetaboLights study metadata.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.metabolightsStudyInput, execute: m.getMetabolightsStudy };
      },
    ),
  ],
};
