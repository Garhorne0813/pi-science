import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const INTEGRITY_SNAPSHOT_VERSION = "v2";

async function fileDigest(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function directoryDigest(root: string): Promise<string> {
  const digest = createHash("sha256");
  const walk = async (directory: string, relativeRoot = ""): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      digest.update(`unreadable:${relativeRoot}\n`);
      return;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = relativeRoot ? `${relativeRoot}/${entry.name}` : entry.name;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        digest.update(`directory:${relativePath}\n`);
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        digest.update(`file:${relativePath}\n`);
        try {
          digest.update(await readFile(fullPath));
        } catch {
          digest.update("unreadable");
        }
        digest.update("\n");
      }
    }
  };
  await walk(root);
  return digest.digest("hex");
}

/** Legacy name-only snapshot used by revisions written before v2 content fingerprints. */
async function legacyIntegritySnapshot(prefix: string): Promise<string[]> {
  const parts: string[] = [];
  try {
    parts.push(
      ...(await readdir(join(prefix, "conda-meta")))
        .filter((name) => name.endsWith(".json"))
        .sort(),
    );
  } catch {
    /* not a conda prefix */
  }
  try {
    const libDir = process.platform === "win32" ? join(prefix, "Lib") : join(prefix, "lib");
    const pythonLib = (await readdir(libDir)).find((name) => /^python3\.\d+$/.test(name));
    if (pythonLib)
      parts.push(
        ...(await readdir(join(libDir, pythonLib, "site-packages")))
          .filter((name) => name.endsWith(".dist-info"))
          .sort(),
      );
  } catch {
    /* no Python site-packages */
  }
  try {
    parts.push(...(await readdir(join(prefix, "library"))).sort());
  } catch {
    /* no R library */
  }
  return parts;
}

/** Content fingerprint of package manifests without invoking a package manager.
 * Conda metadata and Python dist-info are small and are hashed in full. R
 * package names plus DESCRIPTION files cover the package inventory and its
 * declared metadata without hashing an entire R library on every status call. */
export async function captureEnvironmentIntegrity(prefix: string): Promise<string[]> {
  const parts: string[] = [];
  try {
    const root = join(prefix, "conda-meta");
    for (const name of (await readdir(root)).filter((item) => item.endsWith(".json")).sort()) {
      parts.push(
        `${INTEGRITY_SNAPSHOT_VERSION}:conda-meta/${name}:${await fileDigest(join(root, name))}`,
      );
    }
  } catch {
    /* not a conda prefix */
  }

  try {
    const libDir = process.platform === "win32" ? join(prefix, "Lib") : join(prefix, "lib");
    const pythonLib = (await readdir(libDir)).find((name) => /^python3\.\d+$/.test(name));
    if (pythonLib) {
      const root = join(libDir, pythonLib, "site-packages");
      for (const name of (await readdir(root))
        .filter((item) => item.endsWith(".dist-info"))
        .sort()) {
        parts.push(
          `${INTEGRITY_SNAPSHOT_VERSION}:python-dist-info/${name}:${await directoryDigest(join(root, name))}`,
        );
      }
    }
  } catch {
    /* no Python site-packages */
  }

  const rLibraryRoots = [
    ["library", join(prefix, "library")],
    ["lib-R-library", join(prefix, "lib", "R", "library")],
  ] as const;
  for (const [label, root] of rLibraryRoots) {
    try {
      for (const name of (await readdir(root)).sort()) {
        const packagePath = join(root, name);
        const packageInfo = await stat(packagePath).catch(() => null);
        if (!packageInfo) continue;
        if (!packageInfo.isDirectory()) {
          parts.push(
            `${INTEGRITY_SNAPSHOT_VERSION}:r-library/${label}/${name}:${await fileDigest(packagePath)}`,
          );
          continue;
        }
        const description = join(packagePath, "DESCRIPTION");
        const descriptionDigest = await fileDigest(description).catch(() => "missing");
        parts.push(`${INTEGRITY_SNAPSHOT_VERSION}:r-library/${label}/${name}:${descriptionDigest}`);
      }
    } catch {
      /* no R library */
    }
  }
  return parts.sort();
}

function isVersionedIntegritySnapshot(snapshot: readonly string[]): boolean {
  return (
    snapshot.length > 0 &&
    snapshot.every((item) => item.startsWith(`${INTEGRITY_SNAPSHOT_VERSION}:`))
  );
}

export function snapshotDriftError(revisionId: string): string {
  return `Environment revision ${revisionId} was modified outside Pi-Science (for example by a direct pip install into the shared prefix). Roll back or create a new revision via the packages API instead of mutating the prefix.`;
}
/**
 * Reads the recorded format for status checks. Attachments verify legacy
 * inventories before persisting a content fingerprint in the same revision.
 */
export async function inspectEnvironmentIntegrity(
  prefix: string,
  expected: readonly string[] | undefined,
  upgrade = false,
): Promise<{ matches: boolean; updatedSnapshot?: string[] }> {
  const versioned = expected !== undefined && isVersionedIntegritySnapshot(expected);
  if (versioned) {
    const current = await captureEnvironmentIntegrity(prefix);
    return { matches: current.join("\n") === expected.join("\n") };
  }
  const updatedSnapshot = upgrade ? await captureEnvironmentIntegrity(prefix) : undefined;
  if (expected && (await legacyIntegritySnapshot(prefix)).join("\n") !== expected.join("\n"))
    return { matches: false };
  return { matches: true, updatedSnapshot };
}
