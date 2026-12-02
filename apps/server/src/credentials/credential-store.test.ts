import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CredentialStore } from "./credential-store.js";

const roots: string[] = [];
const originalHome = process.env.PI_SCIENCE_HOME;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-science-credentials-"));
  roots.push(root);
  process.env.PI_SCIENCE_HOME = root;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.PI_SCIENCE_HOME;
  else process.env.PI_SCIENCE_HOME = originalHome;
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

describe("credential store", () => {
  it("returns metadata without the managed secret and reads environment credentials explicitly", async () => {
    const store = new CredentialStore();
    const managed = await store.put({
      id: "cred-managed",
      kind: "api_key",
      backend: "managed",
      secret: "managed-secret",
      label: "Managed",
    });
    expect(managed).not.toHaveProperty("secret");
    expect(await store.listMetadata()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ secret: "managed-secret" })]),
    );
    expect(await store.getForRuntime("cred-managed")).toMatchObject({
      secret: "managed-secret",
    });

    process.env.PI_SCIENCE_EXPLICIT_KEY = "environment-secret";
    const environment = await store.put({
      id: "cred-env",
      kind: "api_key",
      backend: "environment",
      environment_variable: "PI_SCIENCE_EXPLICIT_KEY",
    });
    expect(environment).toMatchObject({
      backend: "environment",
      status: "configured",
      environment_variable: "PI_SCIENCE_EXPLICIT_KEY",
    });
    expect(await store.getForRuntime("cred-env")).toMatchObject({
      secret: "environment-secret",
    });
    const persisted = await readFile(
      join(process.env.PI_SCIENCE_HOME!, "credentials.json"),
      "utf8",
    );
    expect(persisted).not.toContain("environment-secret");
    delete process.env.PI_SCIENCE_EXPLICIT_KEY;
  });

  it("keeps credential snapshots private, immutable and fresh between projections", async () => {
    const store = new CredentialStore();
    await store.put({
      id: "snapshot-key",
      kind: "api_key",
      backend: "managed",
      secret: "before-snapshot",
    });
    const first = await store.readSnapshot();
    const value = await first.getForRuntime("snapshot-key");
    value!.metadata.status = "invalid";
    value!.secret = "mutated-copy";
    await store.put({ id: "snapshot-key", secret: "after-snapshot" });
    expect(first.readSync("snapshot-key")).toMatchObject({
      metadata: { status: "configured" },
      secret: "before-snapshot",
    });
    expect(await (await store.readSnapshot()).getForRuntime("snapshot-key")).toMatchObject({
      secret: "after-snapshot",
    });
    expect(await first.listMetadata()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ secret: expect.anything() })]),
    );
    expect(JSON.stringify(first)).not.toContain("before-snapshot");
  });

  it("creates credentials.json with 0600 permissions on POSIX", async () => {
    await new CredentialStore().put({
      id: "cred-mode",
      kind: "api_key",
      backend: "managed",
      secret: "mode-secret",
    });
    const mode = (await stat(join(process.env.PI_SCIENCE_HOME!, "credentials.json"))).mode & 0o777;
    if (process.platform !== "win32") expect(mode).toBe(0o600);
  });

  it("drops persisted secrets when the backend no longer stores them", async () => {
    const store = new CredentialStore();
    const path = join(process.env.PI_SCIENCE_HOME!, "credentials.json");
    await store.put({
      id: "cred-switch",
      kind: "api_key",
      backend: "managed",
      secret: "stale-secret",
    });
    expect(await readFile(path, "utf8")).toContain("stale-secret");

    await store.put({ id: "cred-switch", backend: "external", external_ref: "vault/item" });
    expect(await readFile(path, "utf8")).not.toContain("stale-secret");

    await store.put({
      id: "cred-switch",
      kind: "api_key",
      backend: "managed",
      secret: "stale-secret",
    });
    await store.put({
      id: "cred-switch",
      backend: "environment",
      environment_variable: "PI_SCIENCE_SWITCH_KEY",
    });
    expect(await readFile(path, "utf8")).not.toContain("stale-secret");

    await store.put({
      id: "cred-switch",
      kind: "api_key",
      backend: "managed",
      secret: "stale-secret",
    });
    await store.put({ id: "cred-switch", kind: "none" });
    expect(await readFile(path, "utf8")).not.toContain("stale-secret");
  });

  it("rejects prototype-polluting credential IDs", async () => {
    const store = new CredentialStore();
    await expect(
      store.put({ id: "__proto__", kind: "api_key", backend: "managed", secret: "secret" }),
    ).rejects.toThrow("URL-safe");
    await expect(
      store.putRaw("constructor", { kind: "api_key", backend: "managed" }, "secret"),
    ).rejects.toThrow("URL-safe");
    expect(Object.prototype).not.toHaveProperty("metadata");
  });
});
