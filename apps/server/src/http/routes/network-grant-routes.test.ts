import Fastify from "fastify";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  changeNetworkGrant,
  grantedNetwork,
  readNetworkGrants,
  revokeNetworkGrant,
} from "../../runtime/sandbox/network-grants.js";
import { domainAllowed } from "../../runtime/sandbox/network.js";
import { registerNetworkGrantRoutes } from "./network-grant-routes.js";
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "network-api-")));
  vi.stubEnv("PI_SCIENCE_HOME", root);
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
it("lists, grants, blocks and revokes persistent role-scoped domain decisions", async () => {
  const app = Fastify();
  registerNetworkGrantRoutes(app);
  try {
    const initial = await app.inject({ method: "GET", url: "/api/settings/network" });
    expect(initial.json()).toMatchObject({
      revision: 0,
      rules: [],
      defaultsVersion: 1,
      profiles: {
        analysis: {
          allowedDomains: [],
          defaultDomains: expect.arrayContaining(["rest.uniprot.org"]),
        },
      },
    });
    for (const decision of ["allow", "deny"]) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/settings/network",
            payload: { profile: "analysis", domain: "API.Example.org", decision },
          })
        ).statusCode,
      ).toBe(200);
      const state = (await app.inject({ method: "GET", url: "/api/settings/network" })).json();
      expect(state.rules).toMatchObject([
        { profile: "analysis", domain: "api.example.org", decision, source: "settings" },
      ]);
    }
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/settings/network",
          payload: { profile: "analysis", domain: "api.example.org" },
        })
      ).json(),
    ).toMatchObject({ rules: [], revision: 3 });
  } finally {
    await app.close();
  }
});
it.each([
  { profile: "candidate", domain: "example.org", decision: "allow" },
  { profile: "install", domain: "example.org", decision: "allow" },
  { profile: "analysis", domain: "pastebin.com", decision: "allow" },
  { profile: "analysis", domain: "localhost", decision: "allow" },
  { profile: "analysis", domain: "*.example.org", decision: "allow" },
  { profile: "analysis", domain: "example.org", decision: "allow", source: "approval" },
])("rejects unsafe targets and caller-supplied authority: %j", async (payload) => {
  const app = Fastify();
  registerNetworkGrantRoutes(app);
  try {
    expect(
      (await app.inject({ method: "POST", url: "/api/settings/network", payload })).statusCode,
    ).toBe(400);
  } finally {
    await app.close();
  }
});

it("saves and revokes private IP and port settings", async () => {
  const app = Fastify();
  registerNetworkGrantRoutes(app);
  const payload = { profile: "analysis", domain: "192.168.1.10:8080" };
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/settings/network",
          payload: { ...payload, decision: "allow" },
        })
      ).json(),
    ).toMatchObject({ rules: [expect.objectContaining({ ...payload, decision: "allow" })] });
    expect(
      (await app.inject({ method: "DELETE", url: "/api/settings/network", payload })).json(),
    ).toMatchObject({ rules: [] });
  } finally {
    await app.close();
  }
});

it.each([
  [" HTTPS://API.Company.Internal./v1?token=ignored#fragment ", "https://api.company.internal:443"],
  ["http://nas.company.local:9000/api", "http://nas.company.local:9000"],
  ["http://192.168.1.100:8080/api", "http://192.168.1.100:8080"],
  ["http://api.company.internal/health", "http://api.company.internal:80"],
])("persists only the canonical endpoint of %s", async (url, domain) => {
  const app = Fastify();
  registerNetworkGrantRoutes(app);
  const payload = { profile: "analysis", domain: url };
  const route = "/api/settings/network";
  try {
    const saved = await app.inject({
      method: "POST",
      url: route,
      payload: { ...payload, decision: "allow" },
    });
    expect(saved.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: route })).json()).toMatchObject({
      rules: [{ ...payload, domain, decision: "allow" }],
    });
    const blocked = await app.inject({
      method: "POST",
      url: route,
      payload: { profile: payload.profile, domain: domain + "/other", decision: "deny" },
    });
    expect(blocked.json()).toMatchObject({ rules: [{ domain, decision: "deny" }] });
    const removed = await app.inject({ method: "DELETE", url: route, payload });
    expect(removed.json()).toMatchObject({ rules: [], revision: 3 });
  } finally {
    await app.close();
  }
});

it.each([
  "ftp://api.company.internal",
  "https://user:password@api.company.internal",
  "http://@api.company.internal",
  "https://*.company.internal",
  "https://api.company.internal:65536",
  "https://api.company.internal:0",
  "https://api.company.internal:",
  "http://localhost",
  "http://test.localhost",
  "http://127.0.0.1",
  "http://0x7f000001",
  "http://192.168.257",
  "http://169.254.169.254",
  "http://[::1]",
  "https://api.company.internal\\other",
])("rejects invalid or protected URL targets: %s", async (domain) => {
  await expect(
    changeNetworkGrant({ profile: "analysis", domain, decision: "allow" }, "settings"),
  ).rejects.toThrow();
});

it("uses URL scheme and port for grants and denials, with profile isolation and operator precedence", async () => {
  const domain = "https://api.company.internal:8443";
  await changeNetworkGrant({ profile: "analysis", domain, decision: "allow" }, "settings");
  const state = await readNetworkGrants();
  const network = grantedNetwork({ mode: "none" }, state, "analysis");
  expect(domainAllowed("api.company.internal", 8443, network)).toBe(true);
  expect(domainAllowed("api.company.internal", 8443, network, "http")).toBe(false);
  expect(domainAllowed("api.company.internal", 443, network)).toBe(false);
  expect(domainAllowed("other.company.internal", 8443, network)).toBe(false);
  expect(
    domainAllowed("api.company.internal", 8443, grantedNetwork({ mode: "none" }, state, "mcp")),
  ).toBe(false);

  const baseline = {
    mode: "allowlist" as const,
    allowedDomains: ["api.company.internal:8443"],
    deniedDomains: [],
  };
  await changeNetworkGrant({ profile: "analysis", domain, decision: "deny" }, "settings");
  const blocked = grantedNetwork(baseline, await readNetworkGrants(), "analysis");
  expect(domainAllowed("api.company.internal", 8443, blocked)).toBe(false);
  expect(domainAllowed("api.company.internal", 8443, blocked, "http")).toBe(true);

  const config = join(root, "profiles.json");
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      profiles: { analysis: { deniedDomains: ["*.company.internal:8443"] } },
    }),
    { mode: 0o600 },
  );
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
  await expect(
    changeNetworkGrant({ profile: "analysis", domain, decision: "allow" }, "settings"),
  ).rejects.toThrow("operator");
  await expect(
    changeNetworkGrant(
      { profile: "analysis", domain: "http://metadata.google.internal", decision: "allow" },
      "settings",
    ),
  ).rejects.toThrow("operator");
});

it("fences a pending legacy approval after a Settings URL denial or revocation", async () => {
  const profile = "analysis";
  const domain = "api.example.org";
  const target = "https://api.example.org/v1";
  await changeNetworkGrant({ profile, domain: target, decision: "deny" }, "settings");
  await expect(
    changeNetworkGrant({ profile, domain, decision: "allow" }, "approval", { targetRevision: 0 }),
  ).rejects.toThrow("changed while approval");
  await revokeNetworkGrant(profile, target);
  await expect(
    changeNetworkGrant({ profile, domain, decision: "allow" }, "approval", { targetRevision: 1 }),
  ).rejects.toThrow("changed while approval");
});
