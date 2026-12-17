import { z } from "zod";
import { scienceKind } from "./viewers.js";
const path = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (p) =>
      !p.includes("\\") &&
      !p.includes("\0") &&
      !p.split("/").some((s) => !s || s === "." || s === ".."),
  );
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const source = z
  .strictObject({
    path,
    sha256: hash.optional(),
    binding: z.enum(["live", "live-unpinned", "snapshot", "artifact"]).default("live"),
  })
  .refine((s) => !!s.sha256 === ["snapshot", "artifact"].includes(s.binding));
export const panelSchema = z
  .strictObject({
    id: z.uuid(),
    source,
    viewerId: z.string(),
    settingsVersion: z.literal(1),
    anchorSha256: hash.optional(),
    tableSha256: hash.optional(),
    column: z.string().min(1).max(128).optional(),
    density: source.optional(),
    mapping: source.optional(),
  })
  .refine((p) => {
    const kind =
      scienceKind(p.source.path) ??
      (/\.(fa|faa|fasta|fna)$/i.test(p.source.path) ? "msa" : undefined);
    return (
      !!kind &&
      p.viewerId === "science." + kind &&
      (!p.tableSha256 || !!p.anchorSha256) &&
      (!p.anchorSha256 || (kind === "table" && !!p.column)) &&
      (!p.column || kind === "table") &&
      (!p.density || (kind === "molecule" && /\.(ccp4|map|mrc)$/i.test(p.density.path))) &&
      (!p.mapping || kind === "molecule")
    );
  });
export const workbenchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(120),
    splitX: z.number().min(0.2).max(0.8).optional(),
    splitY: z.number().min(0.2).max(0.8).optional(),
    template: z.enum([
      "auto",
      "single",
      "cols-2",
      "rows-2",
      "main-left-2",
      "main-top-2",
      "grid-2x2",
    ]),
    panels: z.array(panelSchema).min(1).max(8),
  })
  .refine((s) => new Set(s.panels.map((p) => p.id)).size === s.panels.length);
export const saveSchema = z.strictObject({
  id: z.uuid(),
  request_id: z.uuid(),
  expected_revision: z.int().nonnegative(),
  copyFrom: z.strictObject({ id: z.uuid(), revision: z.int().positive() }).optional(),
  observed: z.record(
    z.uuid(),
    z.strictObject({ source: hash.optional(), mapping: hash.optional(), density: hash.optional() }),
  ),
  spec: workbenchSchema,
});
export type Workbench = z.infer<typeof workbenchSchema>;
export type Panel = Workbench["panels"][number];
export type SavedBoard = { id: string; revision: number; spec: Workbench };
export const residueMapSchema = z.object({
  schemaVersion: z.literal(1),
  anchorSpace: z.literal("bio.seq.ref@1"),
  adapterId: z.literal("bio.pdb-to-ref@1"),
  anchorSha256: hash,
  sourceSha256: hash,
  entries: z.array(
    z.object({
      ref: z.int().positive(),
      local: z.object({
        chain: z.string(),
        authSeq: z.int(),
        insCode: z.string().default(""),
        labelSeqId: z.int().positive().optional(),
      }),
    }),
  ),
});
