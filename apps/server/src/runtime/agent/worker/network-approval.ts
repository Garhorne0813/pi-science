import { z } from "zod";
import {
  assertGrantable,
  changeNetworkGrant,
  SHARED_HTTP_PORTS,
  SHARED_TLS_PORTS,
  grantedNetwork,
  networkDomain,
  networkGrantProfile,
  networkGrantTargetKey,
  privateNetworkTarget,
  readNetworkGrants,
  sharedHostnameRevision,
} from "../../sandbox/network-grants.js";
import { analysisNetworkPolicy, profileConfiguration } from "../../sandbox/profiles.js";
import { domainAllowed } from "../../sandbox/network.js";
import type { InteractionBridge } from "./interaction-bridge.js";

/** Shared approval for blocked connections and explicit hostname requests. */
export async function requestNetworkAccess(
  bridge: InteractionBridge,
  params: { domain: string; profile?: "analysis" | "mcp"; reason?: string },
  signal?: AbortSignal,
) {
  const { domain, profile, reason } = z
    .object({
      domain: networkDomain,
      profile: networkGrantProfile.default("analysis"),
      reason: z.string().max(2000).optional(),
    })
    .strict()
    .parse(params);
  const target = privateNetworkTarget(domain);
  const config = await profileConfiguration();
  const shared = config.networkPreset === "shared-analysis";
  const access = shared
    ? "HTTP on ports 80, 443, 8080 and 8443 and raw TCP forwarding on ports 443 and 8443 after TLS ClientHello inspection (the proxy does not verify the TLS handshake)"
    : target
      ? `HTTP and a TCP tunnel on port ${target.port} after TLS ClientHello inspection (the TLS handshake is not verified)`
      : "a TCP tunnel on port 443 after TLS ClientHello inspection (the TLS handshake is not verified)";
  const result = (status: string, message: string) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ status, message }) }],
    details: { status, domain, profile },
  });
  if (shared && target)
    return result("denied", "The Shared analysis preset only prompts for public hostnames.");

  const check = async () => {
    await assertGrantable(profile, domain);
    const current = await profileConfiguration();
    if (current.id !== config.id) throw new Error("Network policy changed; request access again");
    const before = await readNetworkGrants();
    const effective = grantedNetwork(analysisNetworkPolicy(current, profile), before, profile);
    const host = target?.host ?? domain;
    const port = target?.port ?? 443;
    if (effective.mode !== "allowlist") return { before, settled: undefined };
    const endpoints = shared
      ? [
          ...SHARED_TLS_PORTS.map((port) => ({ port, transport: "https" as const })),
          ...SHARED_HTTP_PORTS.map((port) => ({ port, transport: "http" as const })),
        ]
      : [
          { port, transport: "https" as const },
          ...(target ? [{ port, transport: "http" as const }] : []),
        ];
    const eligible = endpoints.filter(({ port, transport }) =>
      domainAllowed(host, port, { ...effective, allowedDomains: [`${host}:${port}`] }, transport),
    );
    if (!eligible.length) {
      return {
        before,
        settled: result(
          "denied",
          "A standing denial blocks this domain. You can review it in Settings → Network.",
        ),
      };
    }
    if (eligible.every(({ port, transport }) => domainAllowed(host, port, effective, transport)))
      return {
        before,
        settled: result("already_allowed", "This destination is already allowed."),
      };
    return { before, settled: undefined };
  };
  const initial = await check();
  if (initial.settled) return initial.settled;
  // Keep the grant commit inside admission; waiting workers read fresh state.
  return bridge.withPermission(
    JSON.stringify(["network", shared ? "shared" : profile, domain]),
    async () => {
      const { before, settled } = await check();
      if (settled) return settled;
      const answer = await bridge.request(`Network access: ${domain}`, "", signal, {
        method: "select",
        kind: "permission",
        message: `${reason ? `${reason}\n\n` : ""}Allow ${domain} over ${access} for ${shared ? "analysis and local MCP" : profile} across all projects? This persists until revoked in Settings → Network.`,
        options: [
          { label: "Always allow", value: "allow" },
          { label: "Deny this request", value: "deny_once" },
          { label: "Never allow", value: "deny" },
        ],
        // The browser resolves these keys against its active locale; the
        // English strings above remain the fallback for older clients.
        presentation: {
          titleKey: "interaction.networkApproval.title",
          titleParams: { domain },
          messageKey: shared
            ? reason
              ? "interaction.networkApproval.sharedWithReason"
              : "interaction.networkApproval.shared"
            : target
              ? reason
                ? "interaction.networkApproval.messageWithReasonHttp"
                : "interaction.networkApproval.messageHttp"
              : reason
                ? "interaction.networkApproval.messageWithReasonTls"
                : "interaction.networkApproval.messageTls",
          messageParams: {
            domain,
            port: target?.port ?? 443,
            profile,
            ...(reason ? { reason } : {}),
          },
          optionLabelKeys: {
            allow: "interaction.networkApproval.alwaysAllow",
            deny_once: "interaction.networkApproval.denyThisRequest",
            deny: "interaction.networkApproval.neverAllow",
          },
        },
      });
      signal?.throwIfAborted();
      if (answer !== "allow" && answer !== "deny")
        return result("denied", "Network access was not granted.");
      if ((await profileConfiguration()).id !== config.id)
        throw new Error("Network policy changed while approval was pending; request access again");
      await changeNetworkGrant(
        { domain, profile: shared ? "analysis" : profile, decision: answer },
        "approval",
        shared
          ? { sharedHostnameRevision: sharedHostnameRevision(before, domain) }
          : { targetRevision: before.targetRevisions[networkGrantTargetKey(profile, domain)] ?? 0 },
        reason,
      );
      return result(
        answer === "allow" ? "granted" : "denied",
        answer === "allow"
          ? "Access granted. The pending connection can continue."
          : "A standing denial was saved.",
      );
    },
    signal,
  );
}
