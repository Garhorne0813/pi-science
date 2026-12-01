import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const drugRegulatory: BuiltinDomain = {
  connectorId: "mcp_builtin_drug_regulatory",
  domain: "drug_regulatory",
  name: "drug-regulatory",
  displayName: "Drug Regulatory",
  description: "Search public openFDA drug labels and Drugs@FDA application records.",
  enabledByDefault: false,
  termsUrl: "https://open.fda.gov/terms/",
  tools: [
    defineTool(
      {
        name: "search_openfda_labels",
        title: "Search Drug Labels",
        description: "Search openFDA structured product labels by a controlled label field.",
        catalogDescription: "Search openFDA structured product labels by a controlled field.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.openFdaLabelSearchInput, execute: m.searchOpenFdaLabels };
      },
    ),
    defineTool(
      {
        name: "get_openfda_label",
        title: "Get Drug Label",
        description: "Retrieve one compact openFDA structured product label by SPL set identifier.",
        catalogDescription: "Retrieve an openFDA label by SPL set identifier.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.openFdaLabelInput, execute: m.getOpenFdaLabel };
      },
    ),
    defineTool(
      {
        name: "search_drugs_fda",
        title: "Search Drugs@FDA",
        description:
          "Search approved drug application records by ingredient, sponsor, or application number.",
        catalogDescription:
          "Search Drugs@FDA applications by ingredient, sponsor, or application number.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.drugsFdaSearchInput, execute: m.searchDrugsFda };
      },
    ),
    defineTool(
      {
        name: "get_drugs_fda_application",
        title: "Get Drugs@FDA Application",
        description: "Retrieve a Drugs@FDA application by exact NDA, ANDA, or BLA number.",
        catalogDescription: "Retrieve a Drugs@FDA application by application number.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.drugsFdaApplicationInput, execute: m.getDrugsFdaApplication };
      },
    ),
  ],
};
