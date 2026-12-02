import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const literatureGraph: BuiltinDomain = {
  connectorId: "mcp_builtin_literature_graph",
  domain: "literature_graph",
  name: "literature-graph",
  displayName: "Literature Graph",
  description: "Search OpenAlex works and authors, then traverse citations and references.",
  enabledByDefault: false,
  termsUrl: "https://openalex.org/terms",
  tools: [
    defineTool(
      {
        name: "search_openalex_works",
        title: "Search OpenAlex Works",
        description:
          "Search OpenAlex scholarly works. Supports publication-year, work-type, open-access, author, source, sorting, and pagination controls.",
        catalogDescription:
          "Search scholarly works with publication, type, access, author, source, and citation filters.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.openAlexSearchInput, execute: m.searchOpenAlexWorks };
      },
    ),
    defineTool(
      {
        name: "get_openalex_work",
        title: "Get OpenAlex Work",
        description: "Retrieve one OpenAlex work by W-id, DOI, PMID, or canonical URL.",
        catalogDescription: "Retrieve a scholarly work by OpenAlex ID, DOI, PMID, or URL.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.openAlexWorkInput, execute: m.getOpenAlexWork };
      },
    ),
    defineTool(
      {
        name: "get_openalex_citations",
        title: "Get OpenAlex Citations",
        description:
          "List works citing an OpenAlex work, ordered by citation count with cursor pagination.",
        catalogDescription: "List works that cite a specified OpenAlex work.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.openAlexCitationsInput, execute: m.getOpenAlexCitations };
      },
    ),
    defineTool(
      {
        name: "get_openalex_references",
        title: "Get OpenAlex References",
        description: "Resolve and retrieve bounded works referenced by an OpenAlex work.",
        catalogDescription: "Retrieve bounded works referenced by a specified OpenAlex work.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.openAlexReferencesInput, execute: m.getOpenAlexReferences };
      },
    ),
    defineTool(
      {
        name: "search_openalex_authors",
        title: "Search OpenAlex Authors",
        description: "Search OpenAlex author profiles with bounded pagination.",
        catalogDescription: "Search author profiles with bounded pagination.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.openAlexAuthorSearchInput, execute: m.searchOpenAlexAuthors };
      },
    ),
  ],
};
