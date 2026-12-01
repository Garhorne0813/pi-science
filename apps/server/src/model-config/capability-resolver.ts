import type { ModelCapabilities } from "@pi-science/contracts";

export const CANONICAL_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const THINKING_LEVEL_SET = new Set<string>(CANONICAL_THINKING_LEVELS);

export type CapabilityPatch = Partial<ModelCapabilities>;

export function normalizeThinkingLevels(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  for (const entry of value) {
    const level = String(entry ?? "");
    if (!THINKING_LEVEL_SET.has(level)) return null;
    seen.add(level);
  }
  if (seen.size === 0) return null;
  return CANONICAL_THINKING_LEVELS.filter((level) => seen.has(level));
}

export function normalizeContextWindow(value: unknown): number | null {
  const number = typeof value === "string" ? Number(value.replaceAll(",", "")) : Number(value);
  return Number.isInteger(number) && number >= 4096 ? number : null;
}
