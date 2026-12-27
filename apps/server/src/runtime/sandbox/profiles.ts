import {
  BUILTIN_DENIED_DOMAINS,
  SHARED_HTTP_PORTS,
  SHARED_TLS_PORTS,
  privateNetworkTarget,
} from "./network-grant-state.js";
export { BUILTIN_DENIED_DOMAINS } from "./network-grant-state.js";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { z } from "zod";
import {
  canonicalDirectory,
  identifyPolicy,
  isSensitiveWorkspaceName,
  isWithin,
  type SandboxPolicy,
} from "./policy-primitives.js";
import { scanSandboxPaths } from "./filesystem-scan.js";
import { canonicalHostGrant, readHostGrants, sameHostGrantDirectory } from "./host-grants.js";
import { readOperatorConfig } from "./operator-config.js";
import {
  SHARED_ALLOWED_DOMAINS,
  SHARED_DENIED_DOMAINS,
  SHARED_NETWORK_PRESET,
} from "./shared-network-preset.js";
import { sandboxPlatformSupported } from "./platform.js";
import { configRoot } from "../../storage/persistence.js";

export const SANDBOX_PROFILES = [
  "analysis",
  "mcp",
  "install",
  "control",
  "byoc",
  "candidate",
] as const;
export type SandboxProfile = (typeof SANDBOX_PROFILES)[number];
const host = z
  .string()
  .max(253)
  .regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/)
  .refine((value) => {
    const [name, port] = value.replace(/^\*\./, "").split(":");
    if (privateNetworkTarget(value)) return true;
    return (
      !!name &&
      name.includes(".") &&
      !isIP(name) &&
      !name.endsWith(".localhost") &&
      !name.endsWith(".local") &&
      (!port || (Number(port) > 0 && Number(port) <= 65535))
    );
  }, "Sandbox targets must be public DNS names or RFC1918 IPv4 addresses with an optional port");
const role = z
  .object({
    allowedDomains: z.array(host).max(256).default([]),
    deniedDomains: z.array(host).max(256).default([]),
  })
  .strict();
const directoryList = z.array(z.string().min(1)).max(128).default([]);
const workspaceKey = z
  .string()
  .refine(
    (path) => isAbsolute(path) && resolve(path) === path,
    "Expected a canonical workspace path",
  );
const directoryGrants = z.object({ readPaths: directoryList, writePaths: directoryList }).strict();
const schema = z
  .object({
    schemaVersion: z.literal(1),
    networkPreset: z.literal(SHARED_NETWORK_PRESET).optional(),
    userReadPaths: directoryList,
    userWritePaths: directoryList,
    workspaceGrants: z.record(workspaceKey, directoryGrants).optional(),
    profiles: z
      .object({
        analysis: role.optional(),
        mcp: role.optional(),
        install: role.optional(),
        control: role.optional(),
        byoc: role.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
export const DEFAULT_PACKAGE_DOMAINS = [
  "conda.anaconda.org:443",
  "repo.anaconda.com:443",
  "pypi.org:443",
  "files.pythonhosted.org:443",
];
export const SCIENCE_NETWORK_DEFAULTS_VERSION = 1;
export const DEFAULT_SCIENCE_DOMAINS = {
  analysis: [
    "eutils.ncbi.nlm.nih.gov",
    "pubchem.ncbi.nlm.nih.gov",
    "rest.uniprot.org",
    "www.ebi.ac.uk",
    "files.rcsb.org",
    "rest.ensembl.org",
    "api.crossref.org",
  ],
  mcp: [
    "eutils.ncbi.nlm.nih.gov",
    "pubchem.ncbi.nlm.nih.gov",
    "rest.uniprot.org",
    "www.ebi.ac.uk",
    "files.rcsb.org",
    "rest.ensembl.org",
    "api.crossref.org",
  ],
} as const;
export async function profileConfiguration() {
  const file = process.env.PI_SCIENCE_SANDBOX_PROFILES;
  const config = schema.parse(file ? await readOperatorConfig(file) : { schemaVersion: 1 });
  return {
    ...config,
    file,
    id: createHash("sha256")
      .update(
        JSON.stringify({
          config,
          file,
          scienceDefaultsVersion: SCIENCE_NETWORK_DEFAULTS_VERSION,
          scienceDefaults: DEFAULT_SCIENCE_DOMAINS,
          ...(config.networkPreset
            ? {
                sharedDefaults: [
                  SHARED_ALLOWED_DOMAINS,
                  SHARED_DENIED_DOMAINS,
                  SHARED_HTTP_PORTS,
                  SHARED_TLS_PORTS,
                ],
              }
            : {}),
        }),
      )
      .digest("hex"),
  };
}
export async function configuredHostGrants(workspace: string) {
  const config = await profileConfiguration();
  const scoped = config.workspaceGrants?.[workspace];
  const reads = new Set([...config.userReadPaths, ...(scoped?.readPaths ?? [])]);
  const writes = new Set([...config.userWritePaths, ...(scoped?.writePaths ?? [])]);
  return [
    ...Array.from(reads)
      .filter((path) => !writes.has(path))
      .map((path) => ({ path, mode: "ro" as const })),
    ...Array.from(writes, (path) => ({ path, mode: "rw" as const })),
  ];
}
export function analysisNetworkPolicy(
  config: Awaited<ReturnType<typeof profileConfiguration>>,
  profile: "analysis" | "mcp",
): Extract<SandboxPolicy["network"], { mode: "allowlist" }> {
  const role = config.profiles[profile];
  const shared = config.networkPreset === SHARED_NETWORK_PRESET;
  const defaults = shared ? SHARED_ALLOWED_DOMAINS : DEFAULT_SCIENCE_DOMAINS[profile];
  const other = profile === "analysis" ? "mcp" : "analysis";
  return {
    mode: "allowlist",
    allowedDomains: role?.allowedDomains.map(defaultPort) ?? [],
    httpsOnlyDomains: shared
      ? defaults.flatMap((domain) => SHARED_TLS_PORTS.map((port) => `${domain}:${port}`))
      : defaults.map(defaultPort),
    ...(shared
      ? {
          preset: SHARED_NETWORK_PRESET,
          httpOnlyDomains: defaults.flatMap((domain) =>
            SHARED_HTTP_PORTS.map((port) => `${domain}:${port}`),
          ),
        }
      : {}),
    deniedDomains: [
      ...new Set([
        ...BUILTIN_DENIED_DOMAINS,
        ...(shared ? SHARED_DENIED_DOMAINS : []),
        ...(role?.deniedDomains ?? []),
        ...(shared ? (config.profiles[other]?.deniedDomains ?? []) : []),
      ]),
    ],
  };
}
const defaultPort = (domain: string) => (domain.includes(":") ? domain : `${domain}:443`);

/** Called only by trusted execution entry points. Role names are never tool args. */
export async function applySandboxProfile(
  policy: SandboxPolicy,
  profile: SandboxProfile,
  options: { inheritFilesystemGrants?: boolean; signal?: AbortSignal } = {},
): Promise<SandboxPolicy> {
  if (policy.scope === "candidate" || policy.scope === "confined") {
    if (profile !== "candidate" || policy.network.mode !== "none")
      throw new Error("Candidate sandbox cannot inherit a broader execution profile");
    return identifyPolicy({ ...policy, profile });
  }
  if (profile === "candidate") throw new Error("Candidate profile requires a candidate binding");
  const config = await profileConfiguration();
  if (config.file && policy.writePaths.some((path) => isWithin(path, config.file!)))
    throw new Error("Sandbox profile config must be outside writable paths");
  const inheritsGrants =
    options.inheritFilesystemGrants !== false && (profile === "analysis" || profile === "mcp");
  const reads = inheritsGrants
    ? await Promise.all(config.userReadPaths.map(canonicalDirectory))
    : [];
  const writes = inheritsGrants
    ? await Promise.all(config.userWritePaths.map(canonicalDirectory))
    : [];
  const live =
    inheritsGrants && sandboxPlatformSupported() ? await readHostGrants(policy.cwd) : undefined;
  for (const entry of live?.grants ?? []) {
    const target = await canonicalHostGrant(entry.path);
    if (!sameHostGrantDirectory(target, entry))
      throw new Error("A granted host folder changed. Remove and re-add the grant.");
    if (policy.denyPaths.some((denied) => isWithin(denied, target.path)))
      throw new Error("Host folder grant overlaps a protected workspace path");
    (entry.mode === "rw" ? writes : reads).push(target.path);
  }
  const scoped = inheritsGrants ? config.workspaceGrants?.[policy.cwd] : undefined;
  if (scoped) {
    const scopedReads = await Promise.all(scoped.readPaths.map(canonicalDirectory));
    const scopedWrites = await Promise.all(scoped.writePaths.map(canonicalDirectory));
    const serviceRoot = await realpath(configRoot());
    for (const path of new Set([...scopedReads, ...scopedWrites])) {
      // Starting a grant inside an already protected subtree would skip the
      // directory entry that a workspace scan normally uses to deny that subtree.
      if (
        isWithin(path, serviceRoot) ||
        isWithin(serviceRoot, path) ||
        policy.denyPaths.some((denied) => isWithin(denied, path)) ||
        path.split(sep).some((part) => part && isSensitiveWorkspaceName(part))
      )
        throw new Error("Workspace sandbox grant overlaps a protected path");
    }
    reads.push(...scopedReads);
    writes.push(...scopedWrites);
  }

  for (const path of new Set([...reads, ...writes])) {
    if (
      [
        homedir(),
        "/",
        "/Users",
        "/home",
        "/usr",
        "/opt",
        "/etc",
        "/var",
        "/private",
        "/tmp",
        "/private/tmp",
      ].includes(path)
    )
      throw new Error("Host grants require narrow directories");
    if (config.file && isWithin(path, config.file))
      throw new Error("Sandbox profile config overlaps a host grant");
  }
  const scanned = await scanSandboxPaths(reads, writes, { signal: options.signal });
  const network =
    config.profiles[profile] ??
    (profile === "install"
      ? { allowedDomains: DEFAULT_PACKAGE_DOMAINS, deniedDomains: [] }
      : undefined);
  return identifyPolicy({
    ...policy,
    profile,
    profilePolicyId: config.id,
    ...(live?.grants.length
      ? { hostGrantRevision: { file: live.file, revision: live.revision } }
      : {}),
    readPaths: [...new Set([...policy.readPaths, ...reads, ...writes])],
    writePaths: [...new Set([...policy.writePaths, ...writes])],
    denyPaths: [...new Set([...policy.denyPaths, ...scanned.denyPaths])].sort(),
    writeDenyPaths: [
      ...new Set([...(policy.writeDenyPaths ?? []), ...scanned.writeDenyPaths]),
    ].sort(),
    network:
      profile === "analysis" || profile === "mcp"
        ? analysisNetworkPolicy(config, profile)
        : network && (network.allowedDomains.length || network.deniedDomains.length)
          ? {
              mode: "allowlist",
              allowedDomains: network?.allowedDomains.map(defaultPort) ?? [],
              deniedDomains: [...BUILTIN_DENIED_DOMAINS, ...(network?.deniedDomains ?? [])],
            }
          : { mode: "none" },
  });
}
