import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const proteinRecords: BuiltinDomain = {
  connectorId: "mcp_builtin_protein_records",
  domain: "protein_records",
  name: "protein-records",
  displayName: "Protein Records",
  description: "Search and retrieve UniProtKB protein records and sequences.",
  enabledByDefault: false,
  termsUrl: "https://www.uniprot.org/help/terms",
  tools: [
    defineTool(
      {
        name: "search_uniprot_proteins",
        title: "Search UniProt Proteins",
        description:
          "Search UniProtKB when no exact accession is available, with controlled organism, review-status, isoform, sorting, and pagination parameters. Do not call this alongside get_uniprot_entry for an accession.",
        catalogDescription:
          "Search UniProtKB when no exact accession is available. Do not call this alongside get_uniprot_entry for an accession.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.uniprotSearchInput, execute: m.searchUniprotProteins };
      },
    ),
    defineTool(
      {
        name: "get_uniprot_entry",
        title: "Get UniProt Entry",
        description:
          "Retrieve compact UniProtKB protein, gene, organism, function, and sequence metadata directly by exact accession. Do not also call search_uniprot_proteins.",
        catalogDescription:
          "Retrieve a compact UniProtKB entry directly by exact accession. Do not also call search_uniprot_proteins.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.uniprotEntryInput, execute: m.getUniprotEntry };
      },
    ),
    defineTool(
      {
        name: "get_uniprot_sequence",
        title: "Get UniProt Sequence",
        description:
          "Retrieve a standalone UniProtKB FASTA record by accession only when sequence output is explicitly needed. Do not call it when get_uniprot_entry already uses include_sequence=true.",
        catalogDescription:
          "Retrieve standalone UniProtKB FASTA by accession only when sequence output is explicitly needed. Do not call it when get_uniprot_entry already uses include_sequence=true.",
      },
      async () => {
        const m = await import("../scientific-data-tertiary.js");
        return { inputSchema: m.uniprotSequenceInput, execute: m.getUniprotSequence };
      },
    ),
  ],
};
