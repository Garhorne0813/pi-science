import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configPath } from "../../storage/persistence.js";
import { runEnvironmentProcess } from "../sandbox/environment-process.js";
import { installPythonWheels, resolvedPythonPackages } from "../sandbox/python-wheel-install.js";
import { readCondaExplicit } from "./conda-explicit.js";
import { environmentPaths, executable } from "./environment-paths.js";
import type { EnvironmentLanguage, EnvironmentRevision } from "./environment-registry.js";

export interface EnvironmentInstallOptions {
  condaExplicit?: string;
  constraints?: string[];
  signal?: AbortSignal;
}

export async function installEnvironmentRevision(
  micromamba: string,
  input: Pick<EnvironmentRevision, "prefix" | "language" | "packages" | "pip_packages">,
  options: EnvironmentInstallOptions,
): Promise<Pick<EnvironmentRevision, "resolved_python_packages" | "pip_wheels">> {
  const finalPrefix = input.prefix;
  // Conda prefixes are not safely relocatable: create at the final path and
  // use registry status as the publication boundary. Failed prefixes are
  // removed before the revision is marked failed.
  // Pass the same canonical paths to the package manager and its sandbox.
  // Pre-create the root so weakly_canonical never probes hidden ancestors.
  const cachePath = configPath(join("micromamba", "pkgs"));
  await mkdir(join(cachePath, "root"), { recursive: true });
  await mkdir(finalPrefix, { recursive: true });
  const cache = await realpath(cachePath);
  const installPrefix = await realpath(finalPrefix);
  const explicitDir = options.condaExplicit ? await mkdtemp(join(cache, ".explicit-")) : undefined;
  try {
    const args = ["create", "--yes", "--prefix", installPrefix];
    if (explicitDir) {
      const manifest = join(explicitDir, "packages.txt");
      await writeFile(manifest, options.condaExplicit!, { flag: "wx" });
      args.push("--file", manifest);
    } else {
      args.push("--channel", "conda-forge", "--strict-channel-priority", ...input.packages);
    }
    if (input.pip_packages?.length) args.push("--always-copy");
    await runEnvironmentProcess(
      micromamba,
      args,
      installPrefix,
      cache,
      20 * 60_000,
      { MAMBA_ROOT_PREFIX: join(cache, "root"), CONDA_PKGS_DIRS: cache, MAMBA_NO_RC: "true" },
      { requireSandbox: !!input.pip_packages?.length, signal: options.signal },
    );
  } finally {
    if (explicitDir) await rm(explicitDir, { recursive: true, force: true });
  }
  if (options.condaExplicit && (await readCondaExplicit(finalPrefix)) !== options.condaExplicit) {
    throw new Error("Rebuilt Conda packages differ from the bound revision");
  }
  if (input.pip_packages?.length) {
    const constraints = options.constraints ?? [];
    const wheels = await installPythonWheels(
      micromamba,
      installPrefix,
      input.pip_packages,
      constraints,
      options.signal,
    );
    const resolved = await resolvedPythonPackages(
      environmentPaths(finalPrefix).python,
      finalPrefix,
      options.signal,
    );
    const installed = new Set(resolved);
    const changed = constraints.filter((pin) => !installed.has(pin));
    if (changed.length)
      throw new Error(
        `Installation would change existing Python dependencies: ${changed.join(", ")}`,
      );
    return { resolved_python_packages: resolved, pip_wheels: wheels };
  }
  await verifyEnvironmentExecutable(finalPrefix, input.language);
  return {};
}

export async function verifyEnvironmentExecutable(
  prefix: string,
  language: EnvironmentLanguage,
): Promise<void> {
  if (language === "r") {
    const rscript = join(
      environmentPaths(prefix).bin,
      process.platform === "win32" ? "Rscript.exe" : "Rscript",
    );
    if (!(await executable(rscript)))
      throw new Error("Environment health check failed: Rscript is missing");
    await runEnvironmentProcess(
      rscript,
      ["-e", "cat(R.version.string)"],
      prefix,
      undefined,
      30_000,
    );
  } else {
    const python = environmentPaths(prefix).python;
    if (!(await executable(python)))
      throw new Error("Environment health check failed: Python executable is missing");
    await runEnvironmentProcess(
      python,
      ["-I", "-B", "-c", "import sys; print(sys.version_info[:2])"],
      prefix,
      undefined,
      30_000,
    );
  }
}
