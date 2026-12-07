import { join, resolve } from "node:path";
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import type { PiConfig } from "@pi-science/contracts";
import { configRoot, metadataRoot } from "../../storage/persistence.js";

export function seedWorkspaceAssets(cwd: string): void {
  // Legacy workspaces still keep state under .pi-science. Registered
  // projects use the relocated state root.
  const marker = join(cwd, ".pi-science");
  if (metadataRoot(cwd) !== marker) return;
  const info = lstatSync(marker, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) rmSync(marker, { force: true });
  mkdirSync(marker, { recursive: true });
}

export function loadDefaultPiConfig(): PiConfig {
  const dataRoot = configRoot();
  const settings = readSettings(dataRoot);
  return {
    model: typeof settings.model === "string" && settings.model ? settings.model : null,
    thinking: typeof settings.thinking === "string" && settings.thinking ? settings.thinking : null,
    compaction_enabled: settings.compaction_enabled !== false,
    compaction_threshold_percent: validThreshold(settings.compaction_threshold_percent),
    model_context_window: positiveInteger(settings.model_context_window),
    model_context_window_override:
      typeof settings.model_context_window_override?.model === "string" &&
      positiveInteger(settings.model_context_window_override.context_window)
        ? {
            model: settings.model_context_window_override.model,
            context_window: positiveInteger(settings.model_context_window_override.context_window)!,
          }
        : undefined,
    model_max_output_tokens: positiveInteger(settings.model_max_output_tokens),
    provider: null,
    api_key: null,
    skills: Array.isArray(settings.skill_paths)
      ? settings.skill_paths.map(String).filter(Boolean)
      : [],
    extensions: [],
  };
}
function readSettings(dataRoot: string): Record<string, any> {
  try {
    return JSON.parse(readFileSync(join(resolve(dataRoot), "config.json"), "utf8")) as Record<
      string,
      any
    >;
  } catch {
    return {};
  }
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function validThreshold(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 50 && parsed <= 95 ? parsed : undefined;
}
