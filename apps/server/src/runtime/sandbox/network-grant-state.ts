import { isIP } from "node:net";
import { z } from "zod";
import type { SandboxPolicy } from "./policy.js";

export const BUILTIN_DENIED_DOMAINS = [
  "pastebin.com",
  "*.pastebin.com",
  "webhook.site",
  "*.webhook.site",
  "api.telegram.org",
  "hooks.slack.com",
  "metadata.google.internal",
];
export const SHARED_HTTP_PORTS = [80, 443, 8080, 8443] as const;
export const SHARED_TLS_PORTS = [443, 8443] as const;
export const networkGrantProfile = z.enum(["analysis", "mcp"]);
export type NetworkGrantProfile = z.infer<typeof networkGrantProfile>;
/** Exact RFC1918 IPv4 endpoints. Missing ports retain the HTTPS default of 443. */
export function privateNetworkTarget(value: string): { host: string; port: number } | undefined {
  const match = /^(\d+\.\d+\.\d+\.\d+)(?::([1-9]\d{0,4}))?$/.exec(value);
  if (!match || isIP(match[1]!) !== 4) return undefined;
  const host = match[1]!,
    [first, second] = host.split(".").map(Number);
  const port = Number(match[2] ?? 443);
  if (
    port > 65535 ||
    !(
      first === 10 ||
      (first === 172 && second! >= 16 && second! <= 31) ||
      (first === 192 && second === 168)
    )
  )
    return undefined;
  return { host, port };
}
function isDnsHostname(host: string) {
  return (
    host.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      host,
    ) &&
    !host.split(".").every((part) => /^(?:0x[0-9a-f]+|\d+)$/.test(part))
  );
}

export type NetworkTransport = "http" | "https";

export function networkUrlTarget(value: string) {
  if (/[\p{Cc}\s\\]/u.test(value)) return undefined;
  const match = /^(https?):\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?(?=[/?#]|$)/i.exec(value);
  if (!match) return undefined;
  const transport = match[1]!.toLowerCase() as NetworkTransport;
  const host = match[2]!.toLowerCase().replace(/\.$/, "");
  const port = Number(match[3] ?? (transport === "https" ? 443 : 80));
  const url = URL.parse(value);
  if (!url || url.hostname.toLowerCase().replace(/\.$/, "") !== host || port < 1 || port > 65535)
    return undefined;
  if (!privateNetworkTarget(host) && (!isDnsHostname(host) || host.endsWith(".localhost")))
    return undefined;
  return { host, port, transport };
}

export const networkDomain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine((domain) => {
    if (privateNetworkTarget(domain)) return true;
    if (!isDnsHostname(domain)) return false;
    return !["localhost", "local", "internal", "localdomain", "home.arpa"].some(
      (suffix) => domain === suffix || domain.endsWith(`.${suffix}`),
    );
  }, "Enter a public hostname or RFC1918 IPv4 address with an optional port; no scheme, path or wildcard");
// The existing approval channel accepts only legacy targets. Settings additionally
// accepts URLs and keeps their protocol plus canonical host and port as the rule key.
export const networkSettingsTarget = z
  .string()
  .trim()
  .max(8192)
  .transform((value, ctx) => {
    const legacy = networkDomain.safeParse(value);
    if (legacy.success) return legacy.data;
    const target = networkUrlTarget(value);
    if (target) return `${target.transport}://${target.host}:${target.port}`;
    ctx.addIssue({
      code: "custom",
      message:
        "Enter an HTTP(S) URL, a public hostname or an RFC1918 IPv4 address with an optional port",
    });
    return z.NEVER;
  });
const rule = z
  .object({
    profile: networkGrantProfile,
    domain: networkSettingsTarget,
    decision: z.enum(["allow", "deny"]),
    createdAt: z.string().datetime(),
    source: z.enum(["settings", "approval"]),
    reason: z.string().max(2000).optional(),
  })
  .strict();
export const networkGrantsSchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.number().int().nonnegative(),
    rules: z.array(rule).max(512),
    targetRevisions: z.record(z.string(), z.number().int().nonnegative()).default({}),
  })
  .strict();
export type NetworkGrants = z.infer<typeof networkGrantsSchema>;
export const networkRuleInput = rule.pick({ profile: true, domain: true, decision: true });

export function isPublicHostnameGrant(domain: string) {
  return networkDomain.safeParse(domain).success && !privateNetworkTarget(domain);
}

export const emptyNetworkGrants = (): NetworkGrants => ({
  schemaVersion: 1,
  revision: 0,
  rules: [],
  targetRevisions: {},
});
export async function readNetworkGrantFile(path: string): Promise<NetworkGrants> {
  // Launchers run as plain Node TypeScript in development, without a TS loader.
  const { readOperatorConfig } = (await import(
    new URL(
      import.meta.url.endsWith(".ts") ? "./operator-config.ts" : "./operator-config.js",
      import.meta.url,
    ).href
  )) as typeof import("./operator-config.js");
  try {
    return networkGrantsSchema.parse(await readOperatorConfig(path, 2 * 1024 * 1024));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyNetworkGrants();
    throw error;
  }
}

export function grantedNetwork(
  base: SandboxPolicy["network"],
  state: NetworkGrants,
  profile: NetworkGrantProfile,
): SandboxPolicy["network"] {
  const shared = base.mode === "allowlist" && base.preset === "shared-analysis";
  const rules = state.rules.filter((rule) => {
    if (rule.profile === profile || (shared && isPublicHostnameGrant(rule.domain))) return true;
    const target = networkUrlTarget(rule.domain);
    return shared && rule.decision === "deny" && target && isPublicHostnameGrant(target.host);
  });
  const allowedDomains = base.mode === "allowlist" ? base.allowedDomains : [];
  const legacyRules = rules.filter((rule) => !rule.domain.includes("://"));
  const urlRules = rules.flatMap((rule) => {
    const target = networkUrlTarget(rule.domain);
    return target ? [{ ...target, decision: rule.decision }] : [];
  });
  // Exact private endpoints retain their role and permit HTTP on the approved port.
  // The shared analysis preset shares public hostname decisions and uses its proxy port sets.
  const privateAllows = legacyRules
    .filter((rule) => rule.decision === "allow")
    .flatMap((rule) => {
      const target = privateNetworkTarget(rule.domain);
      return target ? [`${target.host}:${target.port}`] : [];
    });
  const publicAllows = legacyRules.filter(
    (rule) => rule.decision === "allow" && !privateNetworkTarget(rule.domain),
  );
  const httpsOnlyDomains = [
    ...new Set([
      ...(base.mode === "allowlist" ? (base.httpsOnlyDomains ?? []) : []),
      ...publicAllows.flatMap(({ domain }) =>
        (shared ? SHARED_TLS_PORTS : [443]).map((port) => `${domain}:${port}`),
      ),
    ]),
  ];
  const deniedDomains = [
    ...new Set([
      ...BUILTIN_DENIED_DOMAINS,
      ...(base.mode === "allowlist" ? base.deniedDomains : []),
      ...legacyRules.filter((rule) => rule.decision === "deny").map((rule) => rule.domain),
    ]),
  ];
  return {
    mode: "allowlist",
    allowedDomains: [...new Set([...allowedDomains, ...privateAllows])],
    httpsOnlyDomains,
    ...(shared
      ? {
          preset: base.preset,
          httpOnlyDomains: [
            ...new Set([
              ...(base.httpOnlyDomains ?? []),
              ...publicAllows.flatMap(({ domain }) =>
                SHARED_HTTP_PORTS.map((port) => `${domain}:${port}`),
              ),
            ]),
          ],
        }
      : {}),
    deniedDomains,
    ...(urlRules.length ? { urlRules } : {}),
  };
}

/** A running launcher never accepts a deleted or rolled-back decision ledger. */
export function networkGrantSource(
  base: SandboxPolicy["network"],
  path: string,
  profile: NetworkGrantProfile,
) {
  let revision = 0;
  return async () => {
    const state = await readNetworkGrantFile(path);
    if (state.revision < revision)
      throw new Error("Network permission state was removed or rolled back");
    revision = state.revision;
    return grantedNetwork(base, state, profile);
  };
}

/** Retain target revisions after revocation to detect allow/revoke cycles. */
export const networkGrantTargetKey = (profile: NetworkGrantProfile, domain: string) =>
  JSON.stringify([profile, domain]);
