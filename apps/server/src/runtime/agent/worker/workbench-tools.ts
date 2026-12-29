import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { Type } from "typebox";
import { signWorkbench } from "../workbench-grant.js";
const id = Type.String({ format: "uuid" });
const panel = Type.Object({
  files: Type.Array(
    Type.Object({ path: Type.String(), role: Type.Optional(Type.Literal("density")) }),
    { minItems: 1, maxItems: 2 },
  ),
  viewer_id: Type.Optional(Type.String()),
  anchorSha256: Type.Optional(Type.String()),
  tableSha256: Type.Optional(Type.String()),
  column: Type.Optional(Type.String()),
  mapping: Type.Optional(Type.Object({ path: Type.String(), sha256: Type.String() })),
});
const definitions = [
  {
    name: "workbench_catalog",
    description: "List scientific viewers, supported extensions and layout templates.",
    parameters: Type.Object({}),
  },
  {
    name: "workbench_list",
    description: "List saved workbenches in this project.",
    parameters: Type.Object({}),
  },
  {
    name: "workbench_get",
    description: "Read the latest workbench specification.",
    parameters: Type.Object({ workbench_id: id }),
  },
  {
    name: "workbench_read_snapshot",
    description:
      "Read bounded UTF-8 text from a user-referenced workbench input, authorized by exact workbench ID, revision, path and SHA-256. Follow next_offset until null. Do not use latest files as substitutes. Binary inputs are not supported.",
    parameters: Type.Object({
      workbench_id: id,
      revision: Type.Integer(),
      path: Type.String(),
      sha256: Type.String(),
      offset: Type.Optional(Type.Integer()),
    }),
  },
  {
    name: "workbench_create",
    description:
      "Create a workbench of 1–8 panels. For a model and CCP4 map, list the structure first and the map second with role density. Use UUID request_id. For reference links specify an explicit one-based table column with the exact input tableSha256 and its known reference sequence anchorSha256 (never guess) and only an existing published bio.pdb-to-ref@1 mapping path and hash. Never invent mapping entries.",
    parameters: Type.Object({
      request_id: id,
      title: Type.String(),
      layout_template: Type.Optional(Type.String()),
      panels: Type.Array(panel, { minItems: 1, maxItems: 8 }),
    }),
  },
  {
    name: "workbench_patch",
    description:
      "Edit a workbench by revision. Use a fresh UUID request_id and zero-based panel indices. Operations: rename (value), set_layout_template (value), add_panel (panel), replace_source (index,panel), remove_panel (index), swap_slots (index,target).",
    parameters: Type.Object({
      workbench_id: id,
      request_id: id,
      expected_revision: Type.Integer(),
      operations: Type.Array(
        Type.Object({
          op: Type.String(),
          index: Type.Optional(Type.Integer()),
          target: Type.Optional(Type.Integer()),
          panel: Type.Optional(panel),
          value: Type.Optional(Type.String()),
        }),
      ),
    }),
  },
];
export const workbenchNames = definitions.map((d) => d.name);
export function workbenchTools(
  cwd: string,
  sessionId: string,
  url: string,
  secret: string,
): AgentHarnessTool<{ env: NodeExecutionEnv }>[] {
  return definitions.map((def) => ({
    ...def,
    label: def.name,
    async execute(_id, input, _update, _ctx, _invocation, context) {
      const body = { name: def.name, input };
      const token = signWorkbench(
        secret,
        { cwd, sessionId, scope: "workspace", delegated: false, expires: Date.now() + 60000 },
        body,
      );
      const response = await fetch(url + "/api/workbenches/agent", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pi-science-internal-token": secret,
          "x-workbench-grant": token,
        },
        body: JSON.stringify(body),
        signal: context.abortSignal,
      });
      if (!response.ok) throw new Error("Workbench request failed: " + response.status);
      return {
        content: [{ type: "text" as const, text: await response.text() }],
        details: undefined,
      };
    },
  }));
}
