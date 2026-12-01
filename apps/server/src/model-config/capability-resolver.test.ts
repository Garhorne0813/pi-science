import { describe, expect, it } from "vitest";
import { resolveCapabilities } from "./capability-resolver.js";

describe("capability resolver", () => {
  it("keeps runtime values above manual and discovery values", () => {
    const result = resolveCapabilities("qwen3", [
      { reasoning: false, context_window: 32_768, thinking_levels: ["off"], source: "manual" },
      {
        reasoning: true,
        context_window: 65_536,
        thinking_levels: ["off", "high"],
        source: "discovery",
      },
      {
        reasoning: true,
        context_window: 131_072,
        thinking_levels: ["off", "high", "max"],
        source: "runtime",
        verified_at: "2026-01-01T00:00:00.000Z",
      },
    ]);
    expect(result.capabilities).toMatchObject({
      reasoning: true,
      context_window: 131_072,
      thinking_levels: ["off", "high", "max"],
    });
    expect(result.capability_source).toBe("runtime");
    expect(result.verified_at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("forces thinking off when reasoning is false", () => {
    expect(
      resolveCapabilities("plain-model", [
        { reasoning: false, thinking_levels: ["off", "high"], source: "manual" },
      ]).capabilities,
    ).toMatchObject({ reasoning: false, thinking_levels: ["off"] });
  });
});
