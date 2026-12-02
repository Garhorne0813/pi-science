import { defineTool, type BuiltinDomain, type BuiltinTool } from "../define-tool.js";

export const paperSearch: BuiltinDomain = {
  connectorId: "mcp_builtin_paper_search",
  domain: "paper_search",
  name: "paper-search",
  displayName: "Paper Search",
  description:
    "Search PubMed, arXiv, Crossref, bioRxiv, and medRxiv, and retrieve bounded Europe PMC open-access text.",
  enabledByDefault: true,
  termsUrl: "https://www.crossref.org/documentation/retrieve-metadata/rest-api/",
  privacyUrl: "https://www.nlm.nih.gov/web_policies.html",
  tools: [
    defineTool(
      {
        name: "search_pubmed",
        title: "Search PubMed",
        description:
          "Search PubMed article metadata. Supports field restriction, relevance or publication-date sorting, date filters, and pagination.",
        catalogDescription:
          "Search PubMed metadata with field, date, sort, and pagination controls.",
      },
      async () => {
        const m = await import("../paper-search.js");
        return { inputSchema: m.pubmedSearchInput, execute: m.searchPubmed };
      },
    ),
    defineTool(
      {
        name: "search_arxiv",
        title: "Search arXiv",
        description:
          "Search arXiv preprints. Supports field/category restriction, native arXiv query syntax, relevance/date sorting, IDs, and pagination.",
        catalogDescription:
          "Search arXiv preprints with category, field, date-sort, ID, and pagination controls.",
      },
      async () => {
        const m = await import("../paper-search.js");
        return { inputSchema: m.arxivSearchInput, execute: m.searchArxiv };
      },
    ),
    defineTool(
      {
        name: "search_crossref",
        title: "Search Crossref",
        description:
          "Search Crossref scholarly metadata. Supports fielded queries, publication-date and work-type filters, sorting, and pagination.",
        catalogDescription:
          "Search Crossref metadata with fielded queries, filters, sorting, and pagination.",
      },
      async () => {
        const m = await import("../paper-search.js");
        return { inputSchema: m.crossrefSearchInput, execute: m.searchCrossref };
      },
    ),
    defineTool(
      {
        name: "search_biorxiv_preprints",
        title: "Search bioRxiv / medRxiv Preprints",
        description:
          "List bioRxiv or medRxiv preprints for a closed date interval with category and cursor controls.",
        catalogDescription: "List bioRxiv or medRxiv preprints by date interval and category.",
      },
      async () => {
        const m = await import("../paper-search.js");
        return { inputSchema: m.biorxivSearchInput, execute: m.searchBiorxivPreprints };
      },
    ),
    defineTool(
      {
        name: "get_europe_pmc_full_text",
        title: "Get Europe PMC Full Text",
        description: "Retrieve bounded plain text for an open-access Europe PMC article by PMCID.",
        catalogDescription: "Retrieve bounded open-access article text by PMCID.",
      },
      async () => {
        const m = await import("../paper-search.js");
        return { inputSchema: m.europePmcFullTextInput, execute: m.getEuropePmcFullText };
      },
    ),
  ],
};

function protocolTool(name: string): BuiltinTool {
  const tool = paperSearch.tools.find((item) => item.name === name);
  if (!tool) throw new Error(`Unknown Paper Search tool '${name}'`);
  return tool;
}

export const paperSearchProtocolTools: readonly BuiltinTool[] = [
  protocolTool("search_crossref"),
  protocolTool("search_pubmed"),
  protocolTool("search_arxiv"),
  protocolTool("search_biorxiv_preprints"),
  protocolTool("get_europe_pmc_full_text"),
];
