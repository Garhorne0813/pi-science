import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import type { EnvironmentLanguage } from "./environment-registry.js";

/**
 * Micromamba layouts on Windows are not uniform: some builds place Python in
 * Scripts, while others put python.exe directly under the environment prefix.
 * Prefer the conventional Scripts location, but keep the prefix-root layout
 * usable for health checks, kernels, jobs, and child-process PATH setup.
 */
export function environmentPythonExecutable(
  prefix: string,
  platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): string {
  if (platform !== "win32") return join(prefix, "bin", "python");
  const scriptsPython = join(prefix, "Scripts", "python.exe");
  return exists(scriptsPython) ? scriptsPython : join(prefix, "python.exe");
}

export function environmentPaths(prefix: string, platform = process.platform) {
  const bin = platform === "win32" ? join(prefix, "Scripts") : join(prefix, "bin");
  return {
    virtualEnv: prefix,
    bin,
    python: environmentPythonExecutable(prefix, platform),
    pip: join(bin, platform === "win32" ? "pip.exe" : "pip"),
  };
}

export function environmentExecutable(
  prefix: string,
  language: EnvironmentLanguage,
  platform = process.platform,
): string {
  const paths = environmentPaths(prefix, platform);
  return language === "r"
    ? join(paths.bin, platform === "win32" ? "Rscript.exe" : "Rscript")
    : paths.python;
}

export async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
