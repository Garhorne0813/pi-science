import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const nucleotideArchives: BuiltinDomain = {
  connectorId: "mcp_builtin_nucleotide_archives",
  domain: "nucleotide_archives",
  name: "nucleotide-archives",
  displayName: "Nucleotide Archives",
  description: "Search NCBI GenBank and retrieve bounded sequence records from NCBI and ENA.",
  enabledByDefault: false,
  termsUrl: "https://www.ncbi.nlm.nih.gov/home/about/policies/",
  tools: [
    defineTool(
      {
        name: "search_genbank_sequences",
        title: "Search GenBank Sequences",
        description:
          "Search NCBI Nucleotide records with organism, publication-date, sorting, and pagination controls.",
        catalogDescription:
          "Search NCBI Nucleotide records with organism, date, sorting, and pagination controls.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.genbankSearchInput, execute: m.searchGenbankSequences };
      },
    ),
    defineTool(
      {
        name: "get_genbank_sequence",
        title: "Get GenBank Sequence",
        description:
          "Retrieve a bounded GenBank or FASTA record by accession with optional interval and strand controls.",
        catalogDescription:
          "Retrieve a bounded GenBank or FASTA record by accession, optionally for a sequence interval.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.genbankSequenceInput, execute: m.getGenbankSequence };
      },
    ),
    defineTool(
      {
        name: "get_ena_sequence",
        title: "Get ENA Sequence",
        description: "Retrieve a bounded FASTA record by European Nucleotide Archive accession.",
        catalogDescription: "Retrieve a bounded FASTA record from the European Nucleotide Archive.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.enaSequenceInput, execute: m.getEnaSequence };
      },
    ),
  ],
};
