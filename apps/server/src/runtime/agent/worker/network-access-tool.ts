import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { Object as SchemaObject, Optional, String as SchemaString } from "typebox";
import { z } from "zod";
import { isPublicHostnameGrant, networkDomain } from "../../sandbox/network-grants.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import { requestNetworkAccess } from "./network-approval.js";

const input = z
  .object({
    domain: networkDomain.refine(isPublicHostnameGrant, "A single public hostname is required"),
    reason: z.string().max(2000).optional(),
  })
  .strict();

export function networkAccessTool(
  bridge: InteractionBridge,
): AgentHarnessTool<{ env: NodeExecutionEnv }> {
  return {
    name: "request_network_access",
    label: "Request network access",
    description:
      "Ask the user to authorize one public hostname for sandboxed analysis. Supply the hostname without a scheme, path, port, IP address, or wildcard.",
    parameters: SchemaObject({
      domain: SchemaString(),
      reason: Optional(SchemaString()),
    }),
    async execute(_id, params, _update, _toolContext, _invocation, context) {
      return requestNetworkAccess(bridge, input.parse(params), context.abortSignal);
    },
  };
}
