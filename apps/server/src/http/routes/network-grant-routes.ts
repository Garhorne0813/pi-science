import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  changeNetworkGrant,
  networkSettingsTarget,
  networkGrantProfile,
  networkRuleInput,
  readNetworkGrants,
  revokeNetworkGrant,
} from "../../runtime/sandbox/network-grants.js";
import {
  analysisNetworkPolicy,
  DEFAULT_SCIENCE_DOMAINS,
  SCIENCE_NETWORK_DEFAULTS_VERSION,
  profileConfiguration,
} from "../../runtime/sandbox/profiles.js";

import { SHARED_ALLOWED_DOMAINS } from "../../runtime/sandbox/shared-network-preset.js";

export function registerNetworkGrantRoutes(app: FastifyInstance) {
  app.get("/api/settings/network", async () => {
    const [state, config] = await Promise.all([readNetworkGrants(), profileConfiguration()]);
    return {
      ...state,
      defaultsVersion: SCIENCE_NETWORK_DEFAULTS_VERSION,
      ...(config.networkPreset ? { networkPreset: config.networkPreset } : {}),
      profiles: Object.fromEntries(
        (["analysis", "mcp"] as const).map((profile) => [
          profile,
          {
            defaultDomains: config.networkPreset
              ? SHARED_ALLOWED_DOMAINS
              : DEFAULT_SCIENCE_DOMAINS[profile],
            allowedDomains: config.profiles[profile]?.allowedDomains ?? [],
            deniedDomains: analysisNetworkPolicy(config, profile).deniedDomains,
          },
        ]),
      ),
    };
  });
  app.post("/api/settings/network", async (request, reply) => {
    try {
      return await changeNetworkGrant(networkRuleInput.parse(request.body), "settings");
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : "Invalid network permission" });
    }
  });
  app.delete("/api/settings/network", async (request, reply) => {
    try {
      const value = z
        .object({ profile: networkGrantProfile, domain: networkSettingsTarget })
        .strict()
        .parse(request.body);
      return await revokeNetworkGrant(value.profile, value.domain);
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : "Invalid network permission" });
    }
  });
}
