import { z } from "zod";
import { randomUUID } from "node:crypto";
import { scienceKind } from "@pi-science/contracts/viewers";
import { workbenchSchema, type SavedBoard, type Panel } from "@pi-science/contracts/workbench";

const panel = z.strictObject({
  files: z.union([
    z.tuple([z.strictObject({ path: z.string() })]),
    z.tuple([
      z.strictObject({ path: z.string() }),
      z.strictObject({ path: z.string(), role: z.literal("density") }),
    ]),
  ]),
  viewer_id: z.string().optional(),
  anchorSha256: z.string().optional(),
  tableSha256: z.string().optional(),
  column: z.string().optional(),
  mapping: z.strictObject({ path: z.string(), sha256: z.string() }).optional(),
});
const index = z.int().min(0).max(7);
const operation = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("rename"), value: z.string() }),
  z.strictObject({ op: z.literal("set_layout_template"), value: workbenchSchema.shape.template }),
  z.strictObject({ op: z.literal("add_panel"), panel }),
  z.strictObject({ op: z.literal("remove_panel"), index }),
  z.strictObject({ op: z.literal("replace_source"), index, panel }),
  z.strictObject({ op: z.literal("swap_slots"), index, target: index }),
]);
const empty = z.strictObject({});
export const command = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("workbench_list"), input: empty }),
  z.strictObject({ name: z.literal("workbench_catalog"), input: empty }),
  z.strictObject({
    name: z.literal("workbench_get"),
    input: z.strictObject({ workbench_id: z.uuid() }),
  }),
  z.strictObject({
    name: z.literal("workbench_read_snapshot"),
    input: z.strictObject({
      workbench_id: z.uuid(),
      revision: z.int().positive(),
      path: z.string().min(1).max(2048),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      offset: z.int().min(0).default(0),
    }),
  }),
  z.strictObject({
    name: z.literal("workbench_create"),
    input: z.strictObject({
      request_id: z.uuid(),
      title: z.string(),
      layout_template: workbenchSchema.shape.template.default("auto"),
      panels: z.array(panel).min(1).max(8),
    }),
  }),
  z.strictObject({
    name: z.literal("workbench_patch"),
    input: z.strictObject({
      request_id: z.uuid(),
      workbench_id: z.uuid(),
      expected_revision: z.int().positive(),
      operations: z.array(operation).min(1).max(24),
    }),
  }),
]);
function compile(p: z.infer<typeof panel>): Panel {
  const path = p.files[0].path;
  return {
    id: randomUUID(),
    settingsVersion: 1,
    source: { path, binding: "live" },
    viewerId: p.viewer_id ?? "science." + scienceKind(path),
    density: p.files[1] ? { path: p.files[1].path, binding: "live" } : undefined,
    anchorSha256: p.anchorSha256,
    tableSha256: p.tableSha256,
    column: p.column,
    mapping: p.mapping ? { ...p.mapping, binding: "artifact" } : undefined,
  };
}
export function compileWorkbench(
  input: Extract<
    z.infer<typeof command>,
    { name: "workbench_create" | "workbench_patch" }
  >["input"],
  previous?: SavedBoard,
) {
  if ("panels" in input)
    return {
      title: input.title,
      template: input.layout_template,
      panels: input.panels.map(compile),
    };
  if (!previous) return;
  const spec = structuredClone(previous.spec);
  const panels = spec.panels;
  for (const op of input.operations) {
    if ("index" in op && !panels[op.index]) return;
    switch (op.op) {
      case "rename":
        spec.title = op.value;
        break;
      case "set_layout_template":
        spec.template = op.value;
        break;
      case "add_panel":
        panels.push(compile(op.panel));
        break;
      case "remove_panel":
        panels.splice(op.index, 1);
        break;
      case "replace_source":
        panels[op.index] = compile(op.panel);
        break;
      case "swap_slots": {
        if (!panels[op.target]) return;
        const tmp = panels[op.index]!;
        panels[op.index] = panels[op.target]!;
        panels[op.target] = tmp;
        break;
      }
    }
  }
  return spec;
}
