import { defineTool, type BuiltinDomain } from "../define-tool.js";

export const genomes: BuiltinDomain = {
  connectorId: "mcp_builtin_genomes",
  domain: "genomes",
  name: "genomes",
  displayName: "Genomes",
  description:
    "Query Ensembl annotations and consequences plus bounded UCSC Genome Browser tracks.",
  enabledByDefault: false,
  termsUrl: "https://www.ensembl.org/info/about/legal/disclaimer.html",
  tools: [
    defineTool(
      {
        name: "lookup_ensembl_id",
        title: "Look Up Ensembl ID",
        description:
          "Retrieve Ensembl annotation with transcript expansion, MANE, and phenotype controls.",
        catalogDescription: "Retrieve annotation for an Ensembl stable identifier.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.ensemblLookupInput, execute: m.lookupEnsemblId };
      },
    ),
    defineTool(
      {
        name: "get_ensembl_sequence",
        title: "Get Ensembl Sequence",
        description:
          "Retrieve genomic, cDNA, CDS, or protein sequence for an Ensembl stable identifier.",
        catalogDescription:
          "Retrieve genomic, cDNA, CDS, or protein sequence for an Ensembl identifier.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.ensemblSequenceInput, execute: m.getEnsemblSequence };
      },
    ),
    defineTool(
      {
        name: "run_ensembl_vep",
        title: "Run Ensembl VEP",
        description: "Predict consequences for a human region and reference/alternate allele pair.",
        catalogDescription: "Predict consequences for a human genomic variant.",
      },
      async () => {
        const m = await import("../scientific-data.js");
        return { inputSchema: m.ensemblVepInput, execute: m.runEnsemblVep };
      },
    ),
    defineTool(
      {
        name: "list_ucsc_tracks",
        title: "List UCSC Tracks",
        description: "List or filter bounded track metadata for a UCSC genome assembly.",
        catalogDescription: "List or filter tracks for a UCSC genome assembly.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.ucscTracksInput, execute: m.listUcscTracks };
      },
    ),
    defineTool(
      {
        name: "get_ucsc_track_data",
        title: "Get UCSC Track Data",
        description: "Retrieve bounded UCSC track records for a genomic interval.",
      },
      async () => {
        const m = await import("../scientific-data-expanded.js");
        return { inputSchema: m.ucscTrackDataInput, execute: m.getUcscTrackData };
      },
    ),
  ],
};
