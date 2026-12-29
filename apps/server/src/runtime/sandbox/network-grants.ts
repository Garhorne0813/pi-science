import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { configRoot, withFileWriteLock, writeJsonAtomic } from "../../storage/persistence.js";
import { analysisNetworkPolicy, profileConfiguration } from "./profiles.js";
import {
  networkGrantTargetKey,
  isPublicHostnameGrant,
  SHARED_HTTP_PORTS,
  SHARED_TLS_PORTS,
  networkDomain,
  networkGrantsSchema,
  networkRuleInput,
  networkSettingsTarget,
  networkUrlTarget,
  readNetworkGrantFile,
  privateNetworkTarget,
  type NetworkGrantProfile,
  type NetworkGrants,
} from "./network-grant-state.js";
export * from "./network-grant-state.js";
import { matchesNetworkDomain } from "./network.js";

export function networkGrantsPath() {
  const directory = join(realpathSync(configRoot()), "network-permissions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    realpathSync(directory) !== directory ||
    (process.platform !== "win32" && (info.mode & 0o022 || info.uid !== process.getuid!()))
  )
    throw new Error("Network permissions require a private service-owned directory");
  return join(directory, "grants.json");
}
export const readNetworkGrants = (path = networkGrantsPath()) => readNetworkGrantFile(path);
export function domainMatches(domain: string, pattern: string, port = 443): boolean {
  const target = networkUrlTarget(domain) ?? privateNetworkTarget(domain);
  if (target) {
    domain = target.host;
    port = target.port;
  }
  return matchesNetworkDomain(domain.toLowerCase(), port, pattern);
}
export async function assertGrantable(profile: NetworkGrantProfile, domain: string) {
  domain = networkSettingsTarget.parse(domain);
  const config = await profileConfiguration();
  const policy = analysisNetworkPolicy(config, profile);
  const ports =
    policy.preset === "shared-analysis" && isPublicHostnameGrant(domain)
      ? SHARED_HTTP_PORTS
      : [443];
  if (
    ports.every((port) =>
      policy.deniedDomains.some((pattern) => domainMatches(domain, pattern, port)),
    )
  )
    throw new Error("Domain is blocked by the operator network policy");
}
/** A shared public hostname overlaps both roles and each covered URL endpoint.
 * Use their exact ledger keys, including the revision left by a revoked rule. */
export function sharedHostnameRevision(state: NetworkGrants, hostname: string): number {
  const domains = [
    hostname,
    ...SHARED_HTTP_PORTS.map((port) => `http://${hostname}:${port}`),
    ...SHARED_TLS_PORTS.map((port) => `https://${hostname}:${port}`),
  ];
  return Math.max(
    0,
    ...(["analysis", "mcp"] as const).flatMap((role) =>
      domains.map((domain) => state.targetRevisions[networkGrantTargetKey(role, domain)] ?? 0),
    ),
  );
}

/** Service-owned durable decisions. Revision fencing prevents a pending approval
 * from overwriting a newer denial/revocation recorded in Settings. */
export async function changeNetworkGrant(
  input: z.infer<typeof networkRuleInput>,
  source: "settings" | "approval",
  expectedRevision?: number | { targetRevision: number } | { sharedHostnameRevision: number },
  reason?: string,
) {
  const value = networkRuleInput.parse(input);
  if (source === "approval") networkDomain.parse(value.domain);
  if (value.decision === "allow") await assertGrantable(value.profile, value.domain);
  const path = networkGrantsPath();
  return withFileWriteLock(path, async () => {
    const state = await readNetworkGrants(path);
    const targetKey = networkGrantTargetKey(value.profile, value.domain);
    const changed =
      typeof expectedRevision === "number"
        ? state.revision !== expectedRevision
        : expectedRevision !== undefined &&
          ("sharedHostnameRevision" in expectedRevision
            ? sharedHostnameRevision(state, value.domain) !==
              expectedRevision.sharedHostnameRevision
            : (state.targetRevisions[targetKey] ?? 0) !== expectedRevision.targetRevision);
    if (changed)
      throw new Error(
        "Network permissions changed while approval was pending; request access again",
      );
    state.rules = state.rules.filter(
      (rule) => rule.profile !== value.profile || rule.domain !== value.domain,
    );
    state.rules.push({
      ...value,
      source,
      createdAt: new Date().toISOString(),
      ...(reason ? { reason: reason.slice(0, 2000) } : {}),
    });
    state.revision++;
    recordTargetRevision(state, value.profile, value.domain);
    networkGrantsSchema.parse(state);
    if (Buffer.byteLength(JSON.stringify(state, null, 2)) > 2 * 1024 * 1024)
      throw new Error("Network permission ledger is full; remove unused permissions first");
    await writeJsonAtomic(path, state, { mode: 0o600 });
    return state;
  });
}
export async function revokeNetworkGrant(profile: NetworkGrantProfile, domain: string) {
  domain = networkSettingsTarget.parse(domain);
  const path = networkGrantsPath();
  return withFileWriteLock(path, async () => {
    const state = await readNetworkGrants(path);
    state.rules = state.rules.filter((rule) => rule.profile !== profile || rule.domain !== domain);
    state.revision++;
    recordTargetRevision(state, profile, domain);
    await writeJsonAtomic(path, state, { mode: 0o600 });
    return state;
  });
}

function recordTargetRevision(
  state: Awaited<ReturnType<typeof readNetworkGrants>>,
  profile: NetworkGrantProfile,
  domain: string,
) {
  state.targetRevisions[networkGrantTargetKey(profile, domain)] = state.revision;
  // Fence a pending legacy prompt after an overlapping Settings change.
  const target = networkUrlTarget(domain);
  if (!target) return;
  const legacy = privateNetworkTarget(target.host)
    ? `${target.host}:${target.port}`
    : target.transport === "https" && target.port === 443
      ? target.host
      : undefined;
  if (legacy) state.targetRevisions[networkGrantTargetKey(profile, legacy)] = state.revision;
}
