import type { Json, ScientificDependencies } from "./http.js";

export function envelope(
  source: string,
  request: Json,
  records: Json[],
  total: number | null,
  dependencies: ScientificDependencies,
  next?: unknown,
  warnings: string[] = [],
) {
  return {
    source,
    retrieved_at: (dependencies.now?.() ?? new Date()).toISOString(),
    request,
    count: records.length,
    total,
    ...(next ? { next_page_token: next } : {}),
    ...(warnings.length ? { warnings } : {}),
    records,
  };
}
export function singleEnvelope(
  source: string,
  request: Json,
  record: Json,
  dependencies: ScientificDependencies,
) {
  return {
    source,
    retrieved_at: (dependencies.now?.() ?? new Date()).toISOString(),
    request,
    record,
  };
}
export function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
}
export function numeric(value: unknown): number | null {
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}
export function rows(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter((item): item is Json =>
        Boolean(item && typeof item === "object" && !Array.isArray(item)),
      )
    : [];
}
