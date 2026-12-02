import type { SettingsStore } from "../../storage/settings-store.js";
import type { CapabilityPatch } from "../capability-resolver.js";
import { capabilityPatchFromPayload } from "./capabilities.js";
import { authHeaders, discoverModelRows, discoveryPath, type DiscoveryProtocol } from "./http.js";

export type DiscoveryInput = {
  protocol: DiscoveryProtocol;
  base_url: string;
  auth?: { kind: "api_key" | "none"; secret?: string } | null;
};

export type DiscoveredModel = {
  id: string;
  display_name: string;
  kind?: "chat" | "embedding" | "rerank" | "unknown";
  capabilities: CapabilityPatch;
};

export type DiscoveryProbeResult = {
  ok: true;
  health: "ready";
  models: DiscoveredModel[];
};

function error(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function normalizeBaseUrl(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw) throw error("invalid_resource", "base_url is required");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw error("invalid_resource", "base_url must be a valid absolute URL");
  }
  if (!(["http:", "https:"] as string[]).includes(url.protocol))
    throw error("invalid_resource", "only http(s) endpoint URLs are allowed");
  if (url.username || url.password)
    throw error("invalid_resource", "URL credentials are not allowed");
  let normalized = url.toString();
  while (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

/** Probe a provider's model-list endpoint. Discovery proves reachability and
 *  the advertised catalog, never inference capability. */
export async function discoverModels(
  settings: SettingsStore,
  input: DiscoveryInput,
): Promise<DiscoveryProbeResult> {
  const protocol = input.protocol;
  const baseUrl = normalizeBaseUrl(input.base_url);
  const secret = input.auth?.kind === "api_key" ? input.auth.secret : undefined;
  const config = await settings.read();
  const allowPrivate =
    config.allow_private_providers !== false &&
    process.env.PI_SCIENCE_ALLOW_PRIVATE_PROVIDERS !== "0";
  const rows = await discoverModelRows(
    discoveryPath(protocol, baseUrl),
    protocol,
    authHeaders(protocol, secret ?? null),
    allowPrivate,
  );
  return {
    ok: true,
    health: "ready",
    models: rows.map((row) => {
      const raw =
        row.raw && typeof row.raw === "object" ? (row.raw as Record<string, unknown>) : {};
      const name = raw.display_name ?? raw.name;
      const kind = String(raw.model_type ?? raw.task ?? raw.type ?? "").toLowerCase();
      const modelKind = ["embedding", "embeddings", "text-embedding"].includes(kind)
        ? "embedding"
        : ["rerank", "reranker", "text-reranking"].includes(kind)
          ? "rerank"
          : ["chat", "chat-completion", "text-generation"].includes(kind) ||
              protocol === "anthropic"
            ? "chat"
            : undefined;
      return {
        id: row.id,
        display_name: typeof name === "string" && name.trim() ? name.trim() : row.id,
        ...(modelKind ? { kind: modelKind as "chat" | "embedding" | "rerank" } : {}),
        capabilities: capabilityPatchFromPayload(row.raw, protocol),
      };
    }),
  };
}

export { MODEL_DISCOVERY_LIMITS, discoverModelRows } from "./http.js";
export type { DiscoveryProtocol } from "./http.js";
