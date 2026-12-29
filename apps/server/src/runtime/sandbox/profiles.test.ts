import * as sandboxPlatform from "./platform.js";
import { chmod, link, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it as platformTest, vi } from "vitest";
import { workspacePolicy, identifyPolicy } from "./policy.js";
import {
  applySandboxProfile,
  DEFAULT_SCIENCE_DOMAINS,
  SCIENCE_NETWORK_DEFAULTS_VERSION,
  profileConfiguration,
} from "./profiles.js";
import { domainAllowed } from "./network.js";
import { processSettings } from "./settings.js";
import { workerEnvironment } from "../agent/agent-runtime-client.js";
import { providerHelperPolicy } from "./provider-policy.js";
const it = platformTest.skipIf(!["linux", "darwin"].includes(process.platform));

let root: string, workspace: string, granted: string, config: string;
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "profiles-"));
  workspace = join(root, "workspace");
  granted = join(root, "grant");
  config = join(root, "profiles.json");
  await mkdir(workspace);
  await mkdir(granted);
  vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
  vi.stubEnv("PI_SCIENCE_HOME", join(root, "service"));
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
  await save();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const save = (
  profiles: unknown = {
    analysis: { allowedDomains: ["example.com"] },
    mcp: { allowedDomains: ["api.example.com:8443"] },
  },
) =>
  writeFile(
    config,
    JSON.stringify({ schemaVersion: 1, userReadPaths: [granted], userWritePaths: [], profiles }),
    { mode: 0o600 },
  );
it("keeps host grants and network allowlists separate for analysis, MCP and control helpers", async () => {
  const analysis = await workspacePolicy(workspace);
  expect(analysis.readPaths).toContain(granted);
  expect(analysis.writePaths).not.toContain(granted);
  expect(analysis.network).toMatchObject({
    mode: "allowlist",
    allowedDomains: ["example.com:443"],
  });
  const mcp = await workspacePolicy(workspace, undefined, "mcp");
  expect(mcp.network).toMatchObject({ allowedDomains: ["api.example.com:8443"] });
  for (const role of ["control", "byoc", "install"] as const) {
    const policy = await workspacePolicy(workspace, undefined, role);
    expect(policy.readPaths).not.toContain(granted);
    expect(policy.writePaths).not.toContain(granted);
  }
});
it("offers workspace grants to analysis and user MCP while keeping global grants additive", async () => {
  const other = join(root, "another-workspace");
  const output = join(root, "output");
  await Promise.all([mkdir(other), mkdir(output)]);
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      userReadPaths: [granted],
      workspaceGrants: { [workspace]: { writePaths: [output] } },
    }),
  );
  for (const role of ["analysis", "mcp"] as const) {
    const selected = await workspacePolicy(workspace, undefined, role);
    expect(selected.readPaths).toEqual([workspace, granted, output]);
    expect(selected.writePaths).toEqual([workspace, output]);
    const unselected = await workspacePolicy(other, undefined, role);
    expect(unselected.readPaths).toEqual([other, granted]);
    expect(unselected.writePaths).toEqual([other]);
  }
  for (const role of ["install", "control", "byoc"] as const) {
    const isolated = await workspacePolicy(workspace, undefined, role);
    expect(isolated.readPaths).toEqual([workspace]);
    expect(isolated.writePaths).toEqual([workspace]);
  }
});

it("rejects workspace grants within protected paths and leaves other workspaces usable", async () => {
  const control = join(root, "service");
  const credentials = join(workspace, ".pi-science", "nested");
  const other = join(root, "another-workspace");
  await Promise.all([mkdir(control), mkdir(credentials, { recursive: true }), mkdir(other)]);
  for (const path of [control, credentials]) {
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        workspaceGrants: { [workspace]: { readPaths: [path] } },
      }),
    );
    await expect(workspacePolicy(workspace)).rejects.toThrow("overlaps a protected path");
    expect((await workspacePolicy(other)).readPaths).toEqual([other]);
  }
});

it("applies versioned science defaults to analysis and local MCP over HTTPS", async () => {
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
  expect(SCIENCE_NETWORK_DEFAULTS_VERSION).toBe(1);
  for (const profile of ["analysis", "mcp"] as const) {
    const policy = await workspacePolicy(workspace, undefined, profile);
    expect(policy.network).toMatchObject({
      mode: "allowlist",
      httpsOnlyDomains: DEFAULT_SCIENCE_DOMAINS[profile].map((domain) => `${domain}:443`),
    });
    expect(domainAllowed("rest.uniprot.org", 443, policy.network)).toBe(true);
    expect(domainAllowed("rest.uniprot.org", 443, policy.network, "http")).toBe(false);
    expect(domainAllowed("example.org", 443, policy.network)).toBe(false);
  }
  expect((await workspacePolicy(workspace, undefined, "control")).network).toEqual({
    mode: "none",
  });
});
it("never lets a candidate inherit grants or gain network access", async () => {
  const candidate = identifyPolicy({
    mode: "required",
    scope: "candidate",
    cwd: workspace,
    readPaths: [workspace],
    writePaths: [workspace],
    denyPaths: [],
    network: { mode: "none" },
  });
  await expect(applySandboxProfile(candidate, "analysis")).rejects.toThrow("broader");
  const bound = await applySandboxProfile(candidate, "candidate");
  expect(bound.readPaths).toEqual([workspace]);
  expect(bound.network).toEqual({ mode: "none" });
  await expect(
    processSettings(
      identifyPolicy({
        ...candidate,
        network: { mode: "allowlist", allowedDomains: ["example.com:443"], deniedDomains: [] },
      }),
      [],
    ),
  ).rejects.toThrow("broader");
});
it("refuses profile changes after admission and changes persistent-kernel policy identity", async () => {
  const before = await workspacePolicy(workspace);
  await save({ analysis: { allowedDomains: ["other.example.com"] } });
  expect((await workspacePolicy(workspace)).id).not.toBe(before.id);
  await expect(processSettings(before, [])).rejects.toThrow("changed after admission");
});
it("rejects writable configurations, aliases and unknown widening switches", async () => {
  await chmod(config, 0o644);
  await expect(profileConfiguration()).rejects.toThrow("private single-link");
  await chmod(config, 0o600);
  await link(config, join(root, "alias"));
  await expect(profileConfiguration()).rejects.toThrow("private single-link");
  await rm(join(root, "alias"));
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      profiles: { candidate: { allowedDomains: ["example.com"] } },
    }),
  );
  await expect(profileConfiguration()).rejects.toThrow();
});
it("rejects wildcard-all, loopback IP and invalid-port domain grants", async () => {
  for (const domain of [
    "*",
    "127.0.0.1:443",
    "localhost",
    "x.local",
    "example.com:70000",
    "https://example.com",
  ]) {
    await save({ analysis: { allowedDomains: [domain] } });
    await expect(profileConfiguration()).rejects.toThrow();
  }
});
it("does not accept profile configuration overrides from a workspace Worker", () => {
  expect(
    workerEnvironment({ PI_SCIENCE_SANDBOX_PROFILES: "/untrusted" }).PI_SCIENCE_SANDBOX_PROFILES,
  ).toBe(config);
});
it("refuses host grants covering the operator policy or broad filesystem roots", async () => {
  await writeFile(config, JSON.stringify({ schemaVersion: 1, userReadPaths: [root] }));
  await expect(workspacePolicy(workspace)).rejects.toThrow("overlaps");
  await writeFile(config, JSON.stringify({ schemaVersion: 1, userReadPaths: ["/"] }));
  await expect(workspacePolicy(workspace)).rejects.toThrow("narrow");
});
it("binds each provider helper to its own approved endpoint, SDK and stage without host grants", async () => {
  const stage = join(root, "stage"),
    runtime = join(root, "sdk");
  await mkdir(stage);
  await mkdir(runtime);
  await save({ byoc: { allowedDomains: ["first.example.com", "second.example.com"] } });
  const input = { workspace, stage, runtime };
  const first = await providerHelperPolicy({ ...input, endpoint: "https://first.example.com/v1" });
  expect(first.network).toMatchObject({
    mode: "allowlist",
    allowedDomains: ["first.example.com:443"],
  });
  expect(first.readPaths).toContain(runtime);
  expect(first.writePaths).not.toContain(runtime);
  expect(first.readPaths).not.toContain(granted);
  expect((await providerHelperPolicy(input)).network).toEqual({ mode: "none" });
  expect(
    (await providerHelperPolicy({ ...input, endpoint: "https://second.example.com" })).id,
  ).not.toBe(first.id);
  await expect(
    providerHelperPolicy({ ...input, endpoint: "https://unapproved.example.com" }),
  ).rejects.toThrow("not approved");
  await expect(
    providerHelperPolicy({ ...input, endpoint: "http://first.example.com" }),
  ).rejects.toThrow("HTTPS");
});

it("accepts exact private IPv4 endpoints in operator profiles", async () => {
  await save({
    analysis: {
      allowedDomains: ["192.168.1.10:8080", "10.0.0.1"],
      deniedDomains: ["172.16.1.1:8443"],
    },
  });
  expect((await workspacePolicy(workspace)).network).toMatchObject({
    allowedDomains: ["192.168.1.10:8080", "10.0.0.1:443"],
    deniedDomains: expect.arrayContaining(["172.16.1.1:8443"]),
  });
});

it("uses the opt-in Shared analysis defaults and preserves isolated roles", async () => {
  await writeFile(config, JSON.stringify({ schemaVersion: 1, networkPreset: "shared-analysis" }));
  for (const role of ["analysis", "mcp"] as const) {
    const { network } = await workspacePolicy(workspace, undefined, role);
    expect(domainAllowed("api.openalex.org", 443, network)).toBe(true);
    expect(domainAllowed("api.openalex.org", 8443, network)).toBe(true);
    expect(domainAllowed("api.openalex.org", 8080, network)).toBe(false);
    expect(domainAllowed("api.openalex.org", 8080, network, "http")).toBe(true);
    expect(domainAllowed("api.openalex.org", 9000, network, "http")).toBe(false);
    expect(domainAllowed("arxiv.org", 443, network)).toBe(true);
    expect(domainAllowed("example.com", 443, network)).toBe(false);
  }
  for (const role of ["install", "control", "byoc"] as const) {
    expect(
      domainAllowed(
        "api.openalex.org",
        443,
        (await workspacePolicy(workspace, undefined, role)).network,
      ),
    ).toBe(false);
  }
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      networkPreset: "shared-analysis",
      profiles: {
        analysis: { deniedDomains: ["api.openalex.org"] },
        mcp: {
          allowedDomains: ["s3.us-east-1.amazonaws.com", "my-bucket.s3.us-east-1.amazonaws.com"],
        },
      },
    }),
  );
  const { network } = await workspacePolicy(workspace, undefined, "mcp");
  expect(domainAllowed("api.openalex.org", 443, network)).toBe(false);
  expect(domainAllowed("s3.us-east-1.amazonaws.com", 443, network)).toBe(false);
  expect(domainAllowed("my-bucket.s3.us-east-1.amazonaws.com", 443, network)).toBe(true);
});

it("resolves workspace policy without consulting the user ledger on unsupported platforms", async () => {
  const platform = vi.spyOn(sandboxPlatform, "sandboxPlatformSupported").mockReturnValue(false);
  try {
    const service = join(root, "service");
    await mkdir(service);
    await writeFile(join(service, "host-permissions"), "must not be consulted");
    for (const role of ["analysis", "mcp"] as const) {
      const policy = await workspacePolicy(workspace, undefined, role);
      expect(policy.readPaths).toContain(granted);
      expect(policy.hostGrantRevision).toBeUndefined();
    }
  } finally {
    platform.mockRestore();
  }
});
