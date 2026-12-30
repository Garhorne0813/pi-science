import { createHash, webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { saveSchema, workbenchSchema } from "@pi-science/contracts/workbench";
import { contentDigest, randomIdSuffix, randomUUID, sha256Hex } from "./random-id";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("research identity helpers", () => {
  it("uses WebCrypto for UUID v4 identifiers when randomUUID is available", () => {
    vi.stubGlobal("crypto", webcrypto);
    const id = randomUUID();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(randomIdSuffix()).toMatch(/^[0-9a-f]{12}$/);
    expect(randomUUID()).not.toBe(id);
  });

  it("generates schema-compatible UUID v4 identifiers without randomUUID", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
    });
    const ids = Array.from({ length: 32 }, randomUUID);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(randomIdSuffix()).toMatch(/^[0-9a-f]{12}$/);
    expect(randomIdSuffix(40)).toMatch(/^[0-9a-f]{40}$/);
    const panelId = randomUUID();
    const spec = workbenchSchema.parse({
      title: "HTTP workbench",
      template: "single",
      panels: [{
        id: panelId,
        source: { path: "example.a3m", binding: "live" },
        viewerId: "science.msa",
        settingsVersion: 1,
      }],
    });
    expect(saveSchema.parse({
      id: randomUUID(),
      request_id: randomUUID(),
      expected_revision: 0,
      observed: { [panelId]: {} },
      spec,
    }).spec.panels[0]?.id).toBe(panelId);
  });

  it("computes standard SHA-256 digests through SubtleCrypto", async () => {
    vi.stubGlobal("crypto", webcrypto);
    expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await contentDigest("")).toBe("sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("computes identical standard SHA-256 digests without SubtleCrypto", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
    });
    const samples = [
      "",
      "abc",
      "evaluator-content",
      "a".repeat(1000),
      "科学工作台 🧬",
    ];
    for (const sample of samples) {
      const expected = createHash("sha256").update(sample, "utf8").digest("hex");
      expect(await sha256Hex(sample)).toBe(expected);
      expect(await contentDigest(sample)).toBe(`sha256:${expected}`);
    }
    const binary = new Uint8Array(Array.from({ length: 513 }, (_, index) => index % 256));
    const expectedBinary = createHash("sha256").update(binary).digest("hex");
    expect(await sha256Hex(binary)).toBe(expectedBinary);
  });

  it("supports the HTTP fallback when randomUUID and SubtleCrypto are absent", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
    });
    expect(randomIdSuffix()).toMatch(/^[0-9a-f]{12}$/);
    expect(randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(await contentDigest("abc")).toBe(
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
