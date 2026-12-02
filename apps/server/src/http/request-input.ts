import type { z } from "zod";
import { ApplicationError } from "../modules/application-error.js";

export function parseInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
  message = "Invalid request",
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ApplicationError("invalid_input", "invalid_request", message, {
      issues: result.error.issues,
    });
  return result.data;
}

export function queryString(
  query: unknown,
  key: string,
  fallback = "",
  allowEmpty = false,
): string {
  const value = (query as Record<string, unknown> | null)?.[key];
  return typeof value === "string" && (allowEmpty || value.length > 0) ? value : fallback;
}
