import { readFileSync } from "node:fs";
import {
  bindingSchema,
  endpointSchema,
  modelResourceStateSchema,
  modelSchema,
  providerSchema,
  type ModelResourceState,
} from "@pi-science/contracts";
import { configPath } from "../../storage/persistence.js";

/** Archived model-resource format. It is read only by the explicit migration
 *  preview/import; no current runtime path writes or routes through it. */
const MODEL_RESOURCE_FILE = "model-resources.json";
const MODEL_RESOURCE_SCHEMA_VERSION = 1;

export function legacyResourcePath(): string {
  return configPath(MODEL_RESOURCE_FILE);
}

function emptyModelResourceState(): ModelResourceState {
  return {
    schema_version: MODEL_RESOURCE_SCHEMA_VERSION,
    providers: [],
    models: [],
    endpoints: [],
    bindings: [],
    aliases: {},
    credential_refs: {},
  };
}

function parseState(value: unknown): ModelResourceState {
  const parsed = modelResourceStateSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const state = emptyModelResourceState();
  if (Array.isArray(source.providers))
    state.providers = source.providers.flatMap((item) => {
      const result = providerSchema.safeParse(item);
      return result.success ? [result.data] : [];
    });
  if (Array.isArray(source.models))
    state.models = source.models.flatMap((item) => {
      const result = modelSchema.safeParse(item);
      return result.success ? [result.data] : [];
    });
  if (Array.isArray(source.endpoints))
    state.endpoints = source.endpoints.flatMap((item) => {
      const result = endpointSchema.safeParse(item);
      return result.success ? [result.data] : [];
    });
  if (Array.isArray(source.bindings))
    state.bindings = source.bindings.flatMap((item) => {
      const result = bindingSchema.safeParse(item);
      return result.success ? [result.data] : [];
    });
  if (source.aliases && typeof source.aliases === "object")
    state.aliases = Object.fromEntries(
      Object.entries(source.aliases as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  if (source.credential_refs && typeof source.credential_refs === "object")
    state.credential_refs = Object.fromEntries(
      Object.entries(source.credential_refs as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  const migration = source.migration;
  if (migration && typeof migration === "object") {
    const version = Number((migration as Record<string, unknown>).version);
    const completedAt = (migration as Record<string, unknown>).completed_at;
    if (Number.isInteger(version) && version >= 0 && typeof completedAt === "string")
      state.migration = { version, completed_at: completedAt };
  }
  return state;
}

export interface LegacyResourceReader {
  readSync(): ModelResourceState;
}

export class LegacyModelResourceReader implements LegacyResourceReader {
  readSync(): ModelResourceState {
    try {
      return structuredClone(parseState(JSON.parse(readFileSync(legacyResourcePath(), "utf8"))));
    } catch {
      return emptyModelResourceState();
    }
  }
}
