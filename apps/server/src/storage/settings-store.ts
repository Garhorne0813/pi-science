import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { applicationState } from "./application-state-scope.js";
import type { SqliteStateStore } from "./sqlite/state-store.js";
import { configPath, readJson, writeJsonAtomic } from "./persistence.js";
import { isDeepStrictEqual } from "node:util";
import {
  defaultProgressAppearance,
  progressAppearanceInputSchema,
  progressAppearanceSchema,
  type ProgressAppearance,
} from "@pi-science/contracts";
import type { RuntimeSkillPolicy } from "../runtime/agent/agent-runtime-types.js";

export type SettingsData = {
  egress_audit?: boolean;
  approval_preferences?: { defaultMode: "ask" | "auto" };
  api_keys?: Record<string, string>;
  model?: string;
  thinking?: string;
  compaction_enabled?: boolean;
  /** Automatic citation verification on every settled turn. On when unset;
   *  an explicit false is a stored user choice that stays off. */
  citation_auto_verify?: boolean;
  /** How an inline citation reads in the answer body. `number` when unset. */
  citation_inline_style?: "number" | "identifier";
  compaction_threshold_percent?: number;
  model_context_window?: number;
  model_context_window_override?: { model: string; context_window: number };
  custom_providers?: Array<{
    id: string;
    name: string;
    base_url: string;
    api_key?: string;
    api: string;
    models: string[];
    reasoning?: boolean;
    context_window?: number;
    model_hints?: Record<
      string,
      { context_window?: number; reasoning?: boolean; thinking_levels?: string[] }
    >;
  }>;
  allow_private_providers?: boolean;
  mcp_servers?: string[];
  skills_configured?: boolean;
  skill_paths?: string[];
  skill_policy?: RuntimeSkillPolicy;
  progress_appearance?: ProgressAppearance;
  /** Legacy workspace-scoped policies from the initial 0.2.0 integration. */
  skill_policies?: Record<string, RuntimeSkillPolicy>;
  model_endpoints?: unknown[];
  [key: string]: unknown;
};

// Writes stay strict at the HTTP boundary, but persisted settings may come
// from an older build or a manually edited config. Recover each field
// independently so one stale enum or malformed patterns object cannot discard
// otherwise valid progress preferences.
const storedProgressAppearanceSchema = progressAppearanceSchema.extend({
  preset: progressAppearanceInputSchema.shape.preset.catch(defaultProgressAppearance.preset),
  motion: progressAppearanceInputSchema.shape.motion.catch(defaultProgressAppearance.motion),
  colorMode: progressAppearanceInputSchema.shape.colorMode.catch(
    defaultProgressAppearance.colorMode,
  ),
  patterns: progressAppearanceSchema.shape.patterns.catch(defaultProgressAppearance.patterns),
});

function normalizeSettingsData(config: SettingsData): SettingsData {
  if (config.progress_appearance === undefined) return config;
  return {
    ...config,
    progress_appearance: storedProgressAppearanceSchema.parse(config.progress_appearance),
  };
}

const snapshots = new WeakMap<SqliteStateStore, { revision: number; config: SettingsData }>();
const workerSettings = new AsyncLocalStorage<SettingsData>();

export function withWorkerSettings<T>(settings: SettingsData | undefined, operation: () => T): T {
  return settings ? workerSettings.run(settings, operation) : operation();
}

function publishSnapshot(store: SqliteStateStore, revision: number, config: SettingsData): void {
  if (revision >= (snapshots.get(store)?.revision ?? -1))
    snapshots.set(store, { revision, config: structuredClone(config) });
}
type SettingsRow = { payload_json: string; revision: number };

function assertNoRawCredentials(value: unknown): void {
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (
      /^(?:api[-_]?keys?|authorization|password|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token)$/i.test(
        key,
      ) &&
      item != null
    )
      throw new Error("Raw credentials must be stored in the credential store");
    assertNoRawCredentials(item);
  }
}

export function readApplicationSettingsSync(): SettingsData {
  const store = applicationState();
  if (store) {
    const snapshot = snapshots.get(store);
    if (!snapshot) throw new Error("Application settings have not initialized");
    return structuredClone(snapshot.config);
  }
  const settings = workerSettings.getStore();
  if (settings) return structuredClone(settings);
  try {
    return JSON.parse(readFileSync(configPath("config.json"), "utf8")) as SettingsData;
  } catch {
    return {};
  }
}

export class SettingsStore {
  private writes: Promise<void> = Promise.resolve();
  private cached: { expiresAt: number; value: SettingsData } | undefined;
  private readonly cacheTtlMs = 2_000;

  constructor(private readonly store?: SqliteStateStore) {}

  async read(): Promise<SettingsData> {
    const store = this.store ?? applicationState();
    if (store) {
      const { config, revision } = await this.readStored(store);
      publishSnapshot(store, revision, config);
      return config;
    }
    const settings = workerSettings.getStore();
    if (settings) return structuredClone(settings);
    await this.writes.catch(() => undefined);
    if (this.cached && this.cached.expiresAt > Date.now())
      return structuredClone(this.cached.value);
    const value = normalizeSettingsData(
      await readJson<SettingsData>(configPath("config.json"), {}),
    );
    this.cached = { expiresAt: Date.now() + this.cacheTtlMs, value: structuredClone(value) };
    return value;
  }

  private async readStored(
    store: SqliteStateStore,
  ): Promise<{ config: SettingsData; revision: number }> {
    const row = await store.get<SettingsRow>(
      "SELECT payload_json, revision FROM settings WHERE key = 'application'",
    );
    return {
      config: normalizeSettingsData(row ? (JSON.parse(row.payload_json) as SettingsData) : {}),
      revision: row?.revision ?? 0,
    };
  }

  async update<T>(
    operation: (config: SettingsData) => T | Promise<T>,
    options: { skipUnchanged?: boolean } = {},
  ): Promise<T> {
    const store = this.store ?? applicationState();
    if (store) {
      return store.serializedBounded("settings:application", null, async () => {
        const { config, revision } = await this.readStored(store);
        const before = options.skipUnchanged ? structuredClone(config) : undefined;
        const result = await operation(config);
        const changed = !options.skipUnchanged || !isDeepStrictEqual(before, config);
        if (changed) {
          assertNoRawCredentials(config);
          const saved = await store.run(
            `INSERT INTO settings (key, payload_json, revision, updated_at)
             VALUES ('application', ?, 1, ?)
             ON CONFLICT (key) DO UPDATE SET payload_json = excluded.payload_json,
                revision = settings.revision + 1, updated_at = excluded.updated_at
             WHERE settings.revision = ?`,
            [JSON.stringify(config), new Date().toISOString(), revision],
          );
          if (!saved.changes) throw new Error("Application settings revision changed");
        }
        publishSnapshot(store, revision + Number(changed), config);
        return result;
      });
    }
    if (workerSettings.getStore()) throw new Error("Application settings are read-only in Workers");
    const pending = this.writes
      .catch(() => undefined)
      .then(async () => {
        const config = normalizeSettingsData(
          await readJson<SettingsData>(configPath("config.json"), {}),
        );
        const before = options.skipUnchanged ? structuredClone(config) : undefined;
        const result = await operation(config);
        if (!options.skipUnchanged || !isDeepStrictEqual(before, config))
          await writeJsonAtomic(configPath("config.json"), config);
        this.cached = { expiresAt: Date.now() + this.cacheTtlMs, value: structuredClone(config) };
        return result;
      });
    this.writes = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}
