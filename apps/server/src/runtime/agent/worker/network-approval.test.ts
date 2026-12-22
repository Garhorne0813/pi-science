import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workerEventSchema } from "./protocol.js";
import { InteractionBridge } from "./interaction-bridge.js";
import { saveSessionApproval } from "../../sandbox/session-approval.js";
import { requestNetworkAccess } from "./network-approval.js";
import {
  changeNetworkGrant,
  grantedNetwork,
  readNetworkGrants,
  revokeNetworkGrant,
} from "../../sandbox/network-grants.js";
import { analysisNetworkPolicy, profileConfiguration } from "../../sandbox/profiles.js";
import { domainAllowed } from "../../sandbox/network.js";
import { networkAccessTool } from "./network-access-tool.js";
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "network-approval-")));
  vi.stubEnv("PI_SCIENCE_HOME", root);
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
function request(domain = "api.example.org", profile: "analysis" | "mcp" = "analysis") {
  const events: Array<Record<string, unknown>> = [];
  const bridge = new InteractionBridge((event) => events.push(event));
  const run = (signal?: AbortSignal) =>
    requestNetworkAccess(bridge, { domain, profile, reason: "Download study data" }, signal);
  return { events, bridge, run };
}
it.each(["allow", "deny"])(
  "rechecks duplicate requests across workers after %s is saved",
  async (answer) => {
    const first = request(),
      second = request();
    const a = first.run();
    await vi.waitFor(() => expect(first.events).toHaveLength(1));
    const b = second.run();
    await vi.waitFor(() => expect(second.bridge.hasPending).toBe(true));
    expect(second.events).toHaveLength(0);
    first.bridge.notify("extension_ui_response", { id: first.events[0]!.id, value: answer });
    expect(await a).toMatchObject({
      details: { status: answer === "allow" ? "granted" : "denied" },
    });
    expect(await b).toMatchObject({
      details: { status: answer === "allow" ? "already_allowed" : "denied" },
    });
    expect(second.events).toHaveLength(0);
  },
);

it("does not share a one-request network denial with a waiting caller", async () => {
  const first = request(),
    second = request();
  const a = first.run();
  await vi.waitFor(() => expect(first.events).toHaveLength(1));
  const b = second.run();
  first.bridge.notify("extension_ui_response", { id: first.events[0]!.id, value: "deny_once" });
  await a;
  await vi.waitFor(() => expect(second.events).toHaveLength(1));
  second.bridge.notify("extension_ui_response", { id: second.events[0]!.id, value: "allow" });
  expect(await b).toMatchObject({ details: { status: "granted" } });
});

it.each(["api.example.org", "192.168.1.10:8080"])(
  "persists %s only after approval and avoids reprompting",
  async (domain) => {
    const { events, bridge, run } = request(domain);
    const result = run();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(
      workerEventSchema.safeParse({
        type: "runtime_event",
        event: { ...events[0], runtime_epoch: "network-test", runtime_sequence: 1 },
      }).success,
    ).toBe(true);
    expect(events[0]).toMatchObject({
      type: "interaction.requested",
      method: "select",
      kind: "permission",
      message: expect.stringContaining("across all projects"),
    });
    expect(events[0]).toMatchObject({
      message: expect.stringContaining("TLS handshake is not verified"),
    });
    expect(events[0]).toMatchObject({
      presentation: {
        titleKey: "interaction.networkApproval.title",
        titleParams: { domain },
        messageKey: domain.includes(":")
          ? "interaction.networkApproval.messageWithReasonHttp"
          : "interaction.networkApproval.messageWithReasonTls",
        messageParams: {
          domain,
          profile: "analysis",
          reason: "Download study data",
          port: domain.includes(":") ? 8080 : 443,
        },
        optionLabelKeys: {
          allow: "interaction.networkApproval.alwaysAllow",
          deny_once: "interaction.networkApproval.denyThisRequest",
          deny: "interaction.networkApproval.neverAllow",
        },
      },
    });
    if (domain.includes(":"))
      expect(events[0]).toMatchObject({
        message: expect.stringContaining("HTTP and a TCP tunnel on port 8080"),
      });
    expect((await readNetworkGrants()).rules).toHaveLength(0);
    bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
    expect(await result).toMatchObject({ details: { status: "granted" } });
    const restored = request(domain);
    expect(await restored.run()).toMatchObject({ details: { status: "already_allowed" } });
    expect(restored.events).toHaveLength(0);
  },
);
it("switches the presentation message key with the network target and keeps only locale params", async () => {
  const cases = [
    { domain: "api.example.org", key: "interaction.networkApproval.messageTls", port: 443 },
    { domain: "192.168.1.10:8080", key: "interaction.networkApproval.messageHttp", port: 8080 },
  ];
  for (const { domain, key, port } of cases) {
    const events: Array<Record<string, unknown>> = [];
    const bridge = new InteractionBridge((event) => events.push(event));
    const run = requestNetworkAccess(bridge, { domain, profile: "analysis" });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    const presentation = events[0]!.presentation as {
      messageKey: string;
      messageParams: Record<string, unknown>;
    };
    expect(presentation.messageKey).toBe(key);
    expect(presentation.messageParams).toEqual({ domain, port, profile: "analysis" });
    expect(presentation.messageParams).not.toHaveProperty("access");
    bridge.notify("extension_ui_response", { id: events[0]!.id, value: "deny_once" });
    await run;
  }
});

it.each(["deny_once", "deny"])("handles %s without granting network access", async (answer) => {
  const { events, bridge, run } = request();
  const result = run();
  await vi.waitFor(() => expect(events).toHaveLength(1));
  bridge.notify("extension_ui_response", { id: events[0]!.id, value: answer });
  expect(await result).toMatchObject({ details: { status: "denied" } });
  expect((await readNetworkGrants()).rules).toHaveLength(answer === "deny" ? 1 : 0);
  if (answer === "deny") {
    const next = request();
    expect(await next.run()).toMatchObject({ details: { status: "denied" } });
    expect(next.events).toHaveLength(0);
  }
});
it("cannot replace a newer denial with an old approval", async () => {
  const { events, bridge, run } = request();
  const result = run();
  const failure = expect(result).rejects.toThrow("changed while approval");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  await changeNetworkGrant(
    { profile: "analysis", domain: "api.example.org", decision: "deny" },
    "settings",
  );
  bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
  await failure;
});
it("cancels a pending approval without saving a decision", async () => {
  const { events, run } = request();
  const controller = new AbortController();
  const result = run(controller.signal);
  const failure = expect(result).rejects.toThrow();
  await vi.waitFor(() => expect(events).toHaveLength(1));
  controller.abort();
  await failure;
  expect((await readNetworkGrants()).rules).toHaveLength(0);
});

it.each(["default", "shared-analysis"] as const)(
  "accepts parallel independent approvals without reprompting under %s",
  async (preset) => {
    if (preset === "shared-analysis") await useSharedPreset();
    const requests = [
      request("a.example.org"),
      request("b.example.org"),
      request(preset === "shared-analysis" ? "c.example.org" : "a.example.org", "mcp"),
    ];
    const results = requests.map((item) => item.run());
    await vi.waitFor(() => {
      for (const item of requests) expect(item.events).toHaveLength(1);
    });
    for (let i = 0; i < requests.length; i++) {
      requests[i]!.bridge.notify("extension_ui_response", {
        id: requests[i]!.events[0]!.id,
        value: "allow",
      });
      expect(await results[i]).toMatchObject({ details: { status: "granted" } });
    }
    expect((await readNetworkGrants()).rules).toHaveLength(3);
  },
);

async function useSharedPreset() {
  const config = join(root, "profiles.json");
  await writeFile(config, JSON.stringify({ schemaVersion: 1, networkPreset: "shared-analysis" }), {
    mode: 0o600,
  });
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
}

it.each([
  ["mcp", "api.example.org", false],
  ["analysis", "https://api.example.org:8443", false],
  ["mcp", "http://api.example.org:8080", true],
] as const)(
  "fences a pending shared approval after a %s change to %s (then revoke: %s)",
  async (profile, domain, revoke) => {
    await useSharedPreset();
    const { events, bridge, run } = request();
    const result = run();
    const failure = expect(result).rejects.toThrow("changed while approval");
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await changeNetworkGrant({ profile, domain, decision: "deny" }, "settings");
    if (revoke) await revokeNetworkGrant(profile, domain);
    bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
    await failure;
    expect((await readNetworkGrants()).rules).toHaveLength(revoke ? 0 : 1);
  },
);

it("rejects an old approval even if the same target was allowed then revoked", async () => {
  const { events, bridge, run } = request();
  const result = run();
  const failure = expect(result).rejects.toThrow("changed while approval");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  await changeNetworkGrant(
    { domain: "api.example.org", profile: "analysis", decision: "allow" },
    "settings",
  );
  await revokeNetworkGrant("analysis", "api.example.org");
  bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
  await failure;
  expect((await readNetworkGrants()).rules).toHaveLength(0);
});

it("respects a standing IP denial for port-specific requests", async () => {
  await changeNetworkGrant(
    { profile: "analysis", domain: "192.168.1.10", decision: "deny" },
    "settings",
  );
  const item = request("192.168.1.10:8080");
  expect(await item.run()).toMatchObject({ details: { status: "denied" } });
  expect(item.events).toHaveLength(0);
});

it("still asks for an unapproved private IP in auto mode", async () => {
  await saveSessionApproval(root, "private-session", "auto", 0);
  const item = request("192.168.1.10:8080", "analysis");
  const result = item.run();
  await vi.waitFor(() => expect(item.events).toHaveLength(1));
  expect(item.events[0]).toMatchObject({
    message: expect.stringContaining("HTTP and a TCP tunnel on port 8080"),
  });
  item.bridge.notify("extension_ui_response", { id: item.events[0]!.id, value: "deny_once" });
  expect(await result).toMatchObject({ details: { status: "denied" } });
});

it("honors a matching HTTPS URL denial before opening a hostname approval", async () => {
  await changeNetworkGrant(
    { profile: "analysis", domain: "https://api.example.org/v1", decision: "deny" },
    "settings",
  );
  const { run, events } = request();
  expect(await run()).toMatchObject({ details: { status: "denied" } });
  expect(events).toHaveLength(0);
});

it("shares a proactive hostname approval across analysis and MCP and enforces cross-role denials", async () => {
  const configFile = join(root, "profiles.json");
  await writeFile(
    configFile,
    JSON.stringify({ schemaVersion: 1, networkPreset: "shared-analysis" }),
    { mode: 0o600 },
  );
  vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", configFile);
  const { events, bridge } = request();
  const tool = networkAccessTool(bridge);
  const ask = (domain: string) =>
    tool.execute(
      "request",
      { domain },
      () => {},
      {} as Parameters<typeof tool.execute>[3],
      {} as Parameters<typeof tool.execute>[4],
      {} as Parameters<typeof tool.execute>[5],
    );

  await expect(ask("192.168.1.3")).rejects.toThrow("public hostname");
  expect(await ask("api.openalex.org")).toMatchObject({ details: { status: "already_allowed" } });
  expect(events).toHaveLength(0);
  const approved = ask("science.example.org");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({
    presentation: { messageKey: "interaction.networkApproval.shared" },
  });
  bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
  expect(await approved).toMatchObject({ details: { status: "granted" } });

  const read = async () =>
    grantedNetwork(
      analysisNetworkPolicy(await profileConfiguration(), "mcp"),
      await readNetworkGrants(),
      "mcp",
    );
  expect(domainAllowed("science.example.org", 8443, await read())).toBe(true);
  expect(domainAllowed("science.example.org", 8080, await read(), "http")).toBe(true);
  const already = request("science.example.org", "mcp");
  expect(await already.run()).toMatchObject({ details: { status: "already_allowed" } });
  expect(already.events).toHaveLength(0);

  await revokeNetworkGrant("analysis", "science.example.org");
  expect(domainAllowed("science.example.org", 443, await read())).toBe(false);
  await changeNetworkGrant(
    { profile: "mcp", domain: "science.example.org", decision: "deny" },
    "settings",
  );
  expect(await ask("science.example.org")).toMatchObject({ details: { status: "denied" } });
  expect(events).toHaveLength(1);
});

it.each(["allow", "deny"] as const)(
  "still prompts for private HTTP when the corresponding HTTPS URL has an explicit %s",
  async (decision) => {
    const domain = "192.168.1.10:8080";
    await changeNetworkGrant(
      { profile: "analysis", domain: `https://${domain}`, decision },
      "settings",
    );
    const { events, bridge, run } = request(domain);
    const pending = run();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
    expect(await pending).toMatchObject({ details: { status: "granted" } });
    const network = grantedNetwork({ mode: "none" }, await readNetworkGrants(), "analysis");
    expect(domainAllowed("192.168.1.10", 8080, network, "http")).toBe(true);
    expect(domainAllowed("192.168.1.10", 8080, network, "https")).toBe(decision === "allow");
  },
);

it.each(["approval", "settings"] as const)(
  "allows the remaining shared hostname ports through %s when port 443 is denied",
  async (source) => {
    const domain = "science.example.org";
    const config = join(root, "profiles.json");
    vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", config);
    await writeFile(
      config,
      JSON.stringify({
        schemaVersion: 1,
        networkPreset: "shared-analysis",
        profiles: { mcp: { deniedDomains: [`${domain}:443`] } },
      }),
      { mode: 0o600 },
    );
    if (source === "settings") {
      await changeNetworkGrant({ profile: "analysis", domain, decision: "allow" }, "settings");
    } else {
      const { events, bridge, run } = request(domain, "mcp");
      const approval = run();
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0]?.message).toEqual(
        expect.stringContaining("does not verify the TLS handshake"),
      );
      bridge.notify("extension_ui_response", { id: events[0]!.id, value: "allow" });
      expect(await approval).toMatchObject({ details: { status: "granted" } });
    }
    const state = await readNetworkGrants();
    const profiles = await profileConfiguration();
    for (const role of ["analysis", "mcp"] as const) {
      const network = grantedNetwork(analysisNetworkPolicy(profiles, role), state, role);
      expect(domainAllowed(domain, 443, network)).toBe(false);
      expect(domainAllowed(domain, 443, network, "http")).toBe(false);
      expect(domainAllowed(domain, 8443, network)).toBe(true);
      expect(domainAllowed(domain, 8080, network, "http")).toBe(true);
    }
  },
);
