import { providerFailureCategory, sanitizeProviderError } from "../../security/provider-error.js";

/** A provider failure that pi-agent-core persisted as a `stopReason: "error"` assistant message.
 * The runtime never throws it: the durable record is the only place the reason survives, so both
 * history projection and the server log read it from there. */
export type ModelFailureCategory = "credential_missing" | "upstream_error" | "model_error";
export type ModelFailureLog = (
  level: "info" | "warn" | "error",
  message: string,
  fields?: Record<string, unknown>,
) => void;

export interface ModelFailure {
  category: ModelFailureCategory;
  provider: string;
  model: string;
  reason: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Reads provider, model and category out of a message that failed before producing any content. */
export function modelFailureFrom(message: unknown): ModelFailure | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  const record = message as Record<string, unknown>;
  if (record.role !== "assistant") return null;
  // pi-agent-core also fills `errorMessage` for a user-requested abort ("Request aborted") while it
  // sets `stopReason: "aborted"`; only a provider-side `"error"` is a real failure.
  if (record.stopReason !== "error") return null;
  const reason = sanitizeProviderError(record.errorMessage);
  return {
    category: providerFailureCategory(reason),
    provider: text(record.provider) || "unknown",
    model: text(record.model) || "unknown",
    reason,
  };
}

export function modelFailureText(failure: ModelFailure): string {
  return `Model request failed (${failure.provider}/${failure.model}, ${failure.category}): ${sanitizeProviderError(failure.reason)}`;
}

/** Logs the failure once per completed message; unrelated events stay silent. */
export function reportModelFailure(log: ModelFailureLog, event: unknown): void {
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  const record = event as Record<string, unknown>;
  if (record.type !== "message.completed") return;
  const failure = modelFailureFrom(record.message);
  if (!failure) return;
  log("error", modelFailureText(failure), {
    provider: failure.provider,
    model: failure.model,
    category: failure.category,
  });
}
