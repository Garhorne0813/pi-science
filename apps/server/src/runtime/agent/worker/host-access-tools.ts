import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { Literal, Object as SchemaObject, Optional, String as SchemaString, Union } from "typebox";
import { z } from "zod";
import {
  canonicalHostGrant,
  changeHostGrant,
  coveringHostGrant,
  hostGrantMode,
  hostGrantPathInput,
  readHostGrants,
  sameHostGrantDirectory,
} from "../../sandbox/host-grants.js";
import { isWithin } from "../../sandbox/path-policy.js";
import { configuredHostGrants } from "../../sandbox/profiles.js";
import type { InteractionBridge } from "./interaction-bridge.js";

const request = z
  .object({
    host_path: hostGrantPathInput,
    mode: hostGrantMode.default("ro"),
    reason: z.string().max(1000).optional(),
  })
  .strict();

const result = (details: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(details) }],
  details,
});

export function hostAccessTools(
  cwd: string,
  bridge: InteractionBridge,
): AgentHarnessTool<{ env: NodeExecutionEnv }>[] {
  return [
    {
      name: "list_host_grants",
      label: "List folder access",
      description: "List host folders already authorized for analysis in this workspace.",
      parameters: SchemaObject({}),
      async execute() {
        const [state, configured] = await Promise.all([
          readHostGrants(cwd),
          configuredHostGrants(cwd),
        ]);
        return result({
          grants: [
            ...state.grants.map(({ path, mode }) => ({ path, mode, source: "user" })),
            ...configured.map((entry) => ({ ...entry, source: "operator" })),
          ],
        });
      },
    },
    {
      name: "request_host_access",
      label: "Request folder access",
      description:
        "Ask the user to grant analysis access to a specific directory outside this workspace. Use Bash or a Notebook to work with granted files. The user's answer determines the final access mode.",
      parameters: SchemaObject({
        host_path: SchemaString({
          description:
            "Absolute directory path on the pi-science host, or a path beginning with ~/.",
        }),
        mode: Optional(Union([Literal("ro"), Literal("rw")])),
        reason: Optional(SchemaString()),
      }),
      async execute(_id, params, _update, _ctx, _invocation, context) {
        const { host_path, mode, reason } = request.parse(params);
        const queuedTarget = await canonicalHostGrant(host_path);
        const signal = context.abortSignal;
        return bridge.withPermission(
          JSON.stringify(["host-folder", cwd, queuedTarget.path]),
          async () => {
            const [state, configured] = await Promise.all([
              readHostGrants(cwd),
              configuredHostGrants(cwd),
            ]);
            const target = await canonicalHostGrant(host_path);
            if (!sameHostGrantDirectory(queuedTarget, target))
              throw new Error(
                "The folder changed while the request was queued. Request access again.",
              );
            const covering = state.grants.filter(({ path }) => isWithin(path, target.path));
            let renewExact = false;
            for (const grant of covering) {
              const current =
                grant.path === target.path
                  ? target
                  : await canonicalHostGrant(grant.path).catch(() => undefined);
              if (current && sameHostGrantDirectory(grant, current)) continue;
              if (grant.path !== target.path)
                return result({
                  status: "stale_grant",
                  path: target.path,
                  grantPath: grant.path,
                  message:
                    "A covering folder grant changed. Renew it by requesting that folder directly or remove and re-add it in Settings → Folder access.",
                });
              renewExact = true;
            }
            const existing = coveringHostGrant([...configured, ...covering], target.path, mode);
            if (existing && !renewExact)
              return result({ status: "already_allowed", path: target.path, mode: existing.mode });
            const answer = await bridge.request(`Folder access: ${target.path}`, "", signal, {
              method: "select",
              kind: "permission",
              message: `Allow this workspace to access ${target.path}? Requested: ${mode === "rw" ? "read and write" : "read only"}.${reason ? `\n\n${reason}` : ""}`,
              options: [
                { label: "Allow reading", value: "ro" },
                ...(mode === "rw" ? [{ label: "Allow reading and writing", value: "rw" }] : []),
                { label: "Deny", value: "deny" },
              ],
              presentation: {
                titleKey: "interaction.hostAccess.title",
                titleParams: { path: target.path },
                messageKey: reason
                  ? `interaction.hostAccess.${mode}WithReason`
                  : `interaction.hostAccess.${mode}`,
                messageParams: { path: target.path, ...(reason ? { reason } : {}) },
                optionLabelKeys: {
                  ro: "interaction.hostAccess.allowRead",
                  rw: "interaction.hostAccess.allowWrite",
                  deny: "interaction.hostAccess.deny",
                },
              },
            });
            signal?.throwIfAborted();
            if (answer !== "ro" && !(answer === "rw" && mode === "rw"))
              return result({ status: "denied" });
            await changeHostGrant(cwd, target.path, answer, state, target);
            return result({ status: "granted", path: target.path, mode: answer });
          },
          signal,
        );
      },
    },
  ];
}
