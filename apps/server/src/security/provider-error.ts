const CREDENTIAL =
  /not configured|no api key|api key.*(?:invalid|missing|not set)|invalid.*api key|unauthenticated|unauthori[sz]ed|authentication|\b401\b/i;
const UPSTREAM =
  /rate.?limit|too many requests|\b429\b|\b5\d\d\b|service unavailable|overloaded|upstream|timed out|timeout|econn|fetch failed|network|connection error/i;

export function providerFailureCategory(reason: string) {
  if (CREDENTIAL.test(reason)) return "credential_missing";
  if (UPSTREAM.test(reason)) return "upstream_error";
  return "model_error";
}

/** Project untrusted provider diagnostics onto a fixed vocabulary. Neither
 * response bodies nor nested causes are serialized at this boundary. */
export function sanitizeProviderError(value: unknown): string {
  const detail = value instanceof Error ? value.message : value;
  const message = typeof detail === "string" ? detail.trim() : "";
  // A provider can embed arbitrary numbers in its response, so only recognize
  // status codes in conventional HTTP error positions.
  const status =
    /^(?:HTTP(?: error)?\s+)?([45]\d\d)\b|\b(?:API error|HTTP(?: error)?|status(?: code)?)[: (]+([45]\d\d)\b/i.exec(
      message,
    );
  const code = status?.[1] ?? status?.[2];
  if (code === "429" || /rate.?limit|too many requests/i.test(message))
    return "HTTP 429: Rate limit exceeded";
  if (code === "401" || code === "403" || CREDENTIAL.test(message)) return "Authentication failed";
  if (/context (?:window|length)|maximum context/i.test(message))
    return "Model request exceeded the context window";
  if (/timed out|timeout/i.test(message)) return "Provider request timed out";
  if (code?.startsWith("5") || UPSTREAM.test(message)) return "Upstream service unavailable";
  if (code) return `Provider request failed (HTTP ${code})`;
  return "The model request failed";
}
