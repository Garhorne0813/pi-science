export const viewers = {
  msa: ["a3m", "afa", "aln", "clustal", "clw", "sto", "stockholm", "msa"],
  table: ["csv", "tsv"],
  molecule: [
    "mol",
    "mol2",
    "sdf",
    "smi",
    "smiles",
    "cif",
    "mcif",
    "mmcif",
    "pdb",
    "pqr",
    "xyz",
    "cube",
  ],
  mesh: ["stl", "obj", "ply", "gltf", "glb"],
  fits: ["fits", "fit", "fts"],
  genome: ["bed", "bedgraph", "bdg", "gff", "gff3", "gtf", "vcf"],
  dos: ["dos", "doscar"],
  bands: ["eigenval"],
  qcode: ["qcode"],
  anomaly: ["anom"],
  phase: ["phase"],
} as const;
export type ScienceKind = keyof typeof viewers;
export function scienceKind(path: string): ScienceKind | undefined {
  const base = path.split("/").pop()!.toLowerCase();
  const ext = /^(doscar|eigenval)(\.|$)/.test(base) ? base.split(".")[0]! : base.split(".").pop()!;
  return (Object.keys(viewers) as ScienceKind[]).find((k) =>
    (viewers[k] as readonly string[]).includes(ext),
  );
}

export const viewerInput: Record<ScienceKind, "bytes" | "text" | "url"> = {
  msa: "url",
  table: "text",
  molecule: "text",
  mesh: "bytes",
  fits: "bytes",
  genome: "text",
  dos: "bytes",
  bands: "bytes",
  qcode: "text",
  anomaly: "text",
  phase: "text",
};
export function isScienceKind(kind: string): kind is ScienceKind {
  return Object.hasOwn(viewers, kind);
}

export const inputLimitMiB = { msa: 128, density: 96, mapping: 16, text: 32, bytes: 64 } as const;
export function inputKind(kind: ScienceKind) {
  const load = viewerInput[kind];
  return load === "url" ? "msa" : load;
}

/** Whether a scientific viewer input has a bounded UTF-8 representation that
 *  the Agent snapshot reader may expose. MSA inputs are URL-backed in viewers,
 *  but their alignment formats are text and are safe to read as snapshots. */
export function isSnapshotReadableText(path: string) {
  const extension = path.split("/").pop()?.toLowerCase().split(".").pop() ?? "";
  // Preserve the explicit FASTA aliases and generic text/mapping inputs accepted
  // by the Agent reader before viewer formats were centralized here.
  if (["fa", "faa", "fasta", "fna", "json", "txt"].includes(extension)) return true;
  const kind = scienceKind(path);
  return kind !== undefined && (viewerInput[kind] === "text" || kind === "msa");
}
