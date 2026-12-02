import { describe, expect, it } from "vitest";
import { normalizeContextWindow, normalizeThinkingLevels } from "./capability-resolver.js";

describe("capability normalization", () => {
  it("keeps only known thinking levels in canonical order", () => {
    expect(normalizeThinkingLevels(["high", "off", "max"])).toEqual(["off", "high", "max"]);
    expect(normalizeThinkingLevels(["off", "unknown"])).toBeNull();
    expect(normalizeThinkingLevels([])).toBeNull();
    expect(normalizeThinkingLevels("off")).toBeNull();
  });

  it("normalizes positive context windows and rejects invalid values", () => {
    expect(normalizeContextWindow("32,768")).toBe(32_768);
    expect(normalizeContextWindow(131_072)).toBe(131_072);
    expect(normalizeContextWindow(4095)).toBeNull();
    expect(normalizeContextWindow("not-a-number")).toBeNull();
    expect(normalizeContextWindow(null)).toBeNull();
  });
});
