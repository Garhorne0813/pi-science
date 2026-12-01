import { randomUUID } from "node:crypto";
import type {
  CreateBindingRequest,
  CreateEndpointRequest,
  CreateProviderRequest,
  Endpoint,
  Model,
  ModelRead,
  ModelResourceState,
  Provider,
  ProviderEndpointBinding,
} from "@pi-science/contracts";
import { CredentialStore } from "../../credentials/credential-store.js";
import { SettingsStore } from "../../storage/settings-store.js";
import { withFileWriteLock, writeJsonAtomic } from "../../storage/persistence.js";
import { resolveCapabilities, type CapabilityPatch } from "../capability-resolver.js";
import {
  discoverModels,
  type DiscoveryInput,
  type DiscoveryProbeResult,
} from "../discovery/index.js";
import { legacyResourcePath, LegacyModelResourceReader } from "./legacy-resource-reader.js";

function now(): string {
  return new Date().toISOString();
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "provider"
  );
}

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  let normalized = url.toString();
  while (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return normalized;
}

/** Test-only builder for the archived model-resource format. Production
 *  migration code only reads the file; tests still need representative states
 *  to exercise the explicit importer. */
export class LegacyResourceFixture {
  readonly credentials = new CredentialStore();
  readonly repository = {
    readSync: (): ModelResourceState => new LegacyModelResourceReader().readSync(),
    update: async <T>(operation: (state: ModelResourceState) => T | Promise<T>): Promise<T> =>
      withFileWriteLock(legacyResourcePath(), async () => {
        const state = new LegacyModelResourceReader().readSync();
        const result = await operation(state);
        await writeJsonAtomic(legacyResourcePath(), state);
        return result;
      }),
  };

  async createProvider(input: CreateProviderRequest): Promise<Provider> {
    const requested = input.id?.trim();
    const id = requested
      ? requested.startsWith("user-")
        ? requested
        : `user-${slug(requested)}`
      : `user-${slug(input.name)}`;
    const provider: Provider = {
      id,
      name: input.name.trim(),
      kind: "user",
      adapter: input.adapter,
      enabled: input.enabled,
      catalog_mode: input.catalog_mode,
      auth_kind: input.auth_kind,
      source: "user",
      created_at: now(),
      updated_at: now(),
    };
    return this.repository.update((state) => {
      state.providers.push(provider);
      return structuredClone(provider);
    });
  }

  async createEndpoint(input: CreateEndpointRequest): Promise<Endpoint> {
    const endpoint: Endpoint = {
      id: input.id || `ep_${randomUUID().replaceAll("-", "")}`,
      name: input.name.trim(),
      base_url: normalizeBaseUrl(input.base_url),
      protocol: input.protocol,
      ...(input.api ? { api: input.api } : {}),
      credential_ref: input.credential_ref ?? null,
      enabled: input.enabled,
      health: "unknown",
      data_egress: input.data_egress,
      ...(input.owner_provider_id ? { owner_provider_id: input.owner_provider_id } : {}),
      ...(input.rate_limit ? { rate_limit: input.rate_limit } : {}),
      ...(input.network_policy ? { network_policy: input.network_policy } : {}),
      last_checked_at: null,
      last_error: null,
      created_at: now(),
      updated_at: now(),
    };
    return this.repository.update((state) => {
      state.endpoints.push(endpoint);
      return structuredClone(endpoint);
    });
  }

  async createBinding(input: CreateBindingRequest): Promise<ProviderEndpointBinding> {
    const binding: ProviderEndpointBinding = {
      id: input.id || `bind_${randomUUID().replaceAll("-", "")}`,
      provider_id: input.provider_id,
      endpoint_id: input.endpoint_id,
      enabled: input.enabled,
      priority: input.priority,
      ...(input.model_allowlist ? { model_allowlist: input.model_allowlist } : {}),
      ...(input.model_aliases ? { model_aliases: input.model_aliases } : {}),
      ...(input.headers_policy ? { headers_policy: input.headers_policy } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      created_at: now(),
      updated_at: now(),
    };
    return this.repository.update((state) => {
      state.bindings.push(binding);
      return structuredClone(binding);
    });
  }

  async updateModel(
    providerId: string,
    modelId: string,
    body: Record<string, unknown>,
  ): Promise<ModelRead> {
    const model = await this.repository.update((state) => {
      const provider = state.providers.find((item) => item.id === providerId);
      if (!provider) throw new Error(`Provider '${providerId}' was not found`);
      const existing = state.models.find(
        (item) => item.provider_id === providerId && item.model_id === modelId,
      );
      const bodyCapabilities =
        body.capabilities &&
        typeof body.capabilities === "object" &&
        !Array.isArray(body.capabilities)
          ? (body.capabilities as Record<string, unknown>)
          : {};
      const resolved = resolveCapabilities(modelId, [
        ...(existing
          ? [
              {
                ...existing.capabilities,
                source: existing.capability_source,
                verified_at: existing.verified_at,
              } satisfies CapabilityPatch,
            ]
          : []),
        { ...bodyCapabilities, source: "manual" } as CapabilityPatch,
      ]);
      const next: Model = existing ?? {
        provider_id: providerId,
        model_id: modelId,
        display_name: `${provider.name} · ${modelId}`,
        enabled: true,
        capabilities: resolved.capabilities,
        capability_source: resolved.capability_source,
        verified_at: resolved.verified_at,
        discovered_at: null,
      };
      next.display_name =
        typeof body.display_name === "string" && body.display_name.trim()
          ? body.display_name.trim()
          : next.display_name;
      next.enabled = typeof body.enabled === "boolean" ? body.enabled : next.enabled;
      next.capabilities = resolved.capabilities;
      next.capability_source = resolved.capability_source;
      next.verified_at = resolved.verified_at;
      if (!existing) state.models.push(next);
      return structuredClone(next);
    });
    return {
      ...model,
      id: `${providerId}/${modelId}`,
      available: true,
      routes: [],
    };
  }

  testProviderConfiguration(input: DiscoveryInput): Promise<DiscoveryProbeResult> {
    return discoverModels(new SettingsStore(), input);
  }
}
