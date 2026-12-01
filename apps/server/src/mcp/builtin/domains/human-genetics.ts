import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const humanGenetics: BuiltinDomain = {
  connectorId: "mcp_builtin_human_genetics",
  domain: "human_genetics",
  name: "human-genetics",
  displayName: "Human Genetics",
  description: "Search GWAS Catalog studies and associations plus FinnGen PheWAS data.",
  enabledByDefault: false,
  termsUrl: "https://www.ebi.ac.uk/about/terms-of-use",
  tools: [
    defineTool(
      {
        name: "search_gwas_studies",
        title: "Search GWAS Studies",
        description:
          "Search GWAS Catalog v2 studies by reported trait, EFO trait, PubMed ID, or GCST accession.",
        catalogDescription:
          "Search curated GWAS Catalog studies by trait, publication, or accession.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.gwasStudiesInput, execute: m.searchGwasStudies };
      },
    ),
    defineTool(
      {
        name: "search_gwas_associations",
        title: "Search GWAS Associations",
        description:
          "Search GWAS Catalog v2 associations by EFO trait, rsID, mapped gene, or GCST accession.",
        catalogDescription: "Search GWAS Catalog associations by trait, variant, gene, or study.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.gwasAssociationsInput, execute: m.searchGwasAssociations };
      },
    ),
    defineTool(
      {
        name: "get_gwas_study",
        title: "Get GWAS Study",
        description: "Retrieve one GWAS Catalog v2 study by GCST accession.",
        catalogDescription: "Retrieve a GWAS Catalog study by GCST accession.",
      },
      async () => {
        const m = await import("../scientific-data-secondary.js");
        return { inputSchema: m.gwasStudyInput, execute: m.getGwasStudy };
      },
    ),
    defineTool(
      {
        name: "search_phewas",
        title: "Search FinnGen PheWAS",
        description: "Search FinnGen R12 genes and phenotype terms.",
        catalogDescription: "Search FinnGen PheWeb genes and phenotypes.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.phewasSearchInput, execute: m.searchPhewas };
      },
    ),
    defineTool(
      {
        name: "get_phewas_variant",
        title: "Get FinnGen Variant PheWAS",
        description: "Retrieve bounded phenotype associations for a genomic variant.",
        catalogDescription: "Retrieve phenotype associations for a genomic variant.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.phewasVariantInput, execute: m.getPhewasVariant };
      },
    ),
  ],
};
