import type { BuiltinDomain } from "./define-tool.js";
import { biomart } from "./domains/biomart.js";
import { cellguide } from "./domains/cellguide.js";
import { chembl } from "./domains/chembl.js";
import { chemistry } from "./domains/chemistry.js";
import { clinicalTrials } from "./domains/clinical-trials.js";
import { drugRegulatory } from "./domains/drug-regulatory.js";
import { genesOntologies } from "./domains/genes-ontologies.js";
import { genomes } from "./domains/genomes.js";
import { humanGenetics } from "./domains/human-genetics.js";
import { literatureGraph } from "./domains/literature-graph.js";
import { nucleotideArchives } from "./domains/nucleotide-archives.js";
import { omicsArchives } from "./domains/omics-archives.js";
import { paperSearch } from "./domains/paper-search.js";
import { proteinAnnotation } from "./domains/protein-annotation.js";
import { proteinRecords } from "./domains/protein-records.js";
import { regulation } from "./domains/regulation.js";
import { structures } from "./domains/structures.js";
import { targetDiscovery } from "./domains/target-discovery.js";

export const scientificDomains = [
  literatureGraph,
  clinicalTrials,
  structures,
  genesOntologies,
  genomes,
  cellguide,
  proteinAnnotation,
  omicsArchives,
  chemistry,
  regulation,
  biomart,
  drugRegulatory,
  humanGenetics,
  proteinRecords,
  nucleotideArchives,
  targetDiscovery,
  chembl,
] as const satisfies readonly BuiltinDomain[];

export const builtinDomains = [
  paperSearch,
  ...scientificDomains,
] as const satisfies readonly BuiltinDomain[];

export function getScientificDomain(id: string): BuiltinDomain {
  const domain = scientificDomains.find((item) => item.domain === id);
  if (!domain) throw new Error(`Unknown scientific data connector '${id}'`);
  return domain;
}

export function getBuiltinDomain(id: string): BuiltinDomain {
  const domain = builtinDomains.find((item) => item.domain === id);
  if (!domain) throw new Error(`Unknown builtin connector '${id}'`);
  return domain;
}
