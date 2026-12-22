import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { isSensitiveWorkspaceName } from "./path-policy.js";

const METADATA_BATCH_SIZE = 32;
const WRITABLE_DIRECTORY_LIMIT = 200_000;

// Include absent control paths so SRT placeholders do not change a running
// kernel's policy identity on the next scan.
const PROTECTED_NAMES = [
  ".pi-science",
  ".pi",
  ".git",
  ".env",
  ".ssh",
  ".aws",
  "node_modules",
  ".bash_profile",
  ".bashrc",
  ".claude",
  ".gitconfig",
  ".gitmodules",
  ".idea",
  ".mcp.json",
  ".profile",
  ".ripgreprc",
  ".vscode",
  ".zprofile",
  ".zshrc",
];

/** Limit writable directory discovery across the grants in one scan. Read
 * protection still needs complete metadata, including in downgraded subtrees. */
export async function scanSandboxPaths(
  readPaths: readonly string[],
  writePaths: readonly string[],
  {
    signal,
    directoryLimit = WRITABLE_DIRECTORY_LIMIT,
  }: {
    signal?: AbortSignal;
    directoryLimit?: number;
  } = {},
) {
  const denied = new Set<string>();
  const readOnly: string[] = [];
  const writableRoots = new Set(writePaths);
  let writableDirectories = 0;

  async function visit(directory: string, writable: boolean): Promise<void> {
    signal?.throwIfAborted();
    const children: string[] = [];
    let names: string[] = [];
    async function inspectBatch() {
      const batch = await Promise.all(
        names.map(async (name) => {
          const path = join(directory, name);
          return { path, info: isSensitiveWorkspaceName(name) ? undefined : await lstat(path) };
        }),
      );
      for (const { path, info } of batch) {
        if (info?.isDirectory()) children.push(path);
        else if (!info?.isFile() || info.nlink !== 1) denied.add(path);
      }
      names = [];
    }
    for await (const entry of await opendir(directory)) {
      signal?.throwIfAborted();
      names.push(entry.name);
      if (names.length === METADATA_BATCH_SIZE) await inspectBatch();
    }
    if (names.length) await inspectBatch();

    const frontierIndex = readOnly.length;
    for (const child of children.sort()) {
      if (writable && writableDirectories === directoryLimit) {
        readOnly.splice(frontierIndex, readOnly.length - frontierIndex, directory);
        writable = false;
      }
      if (writable) writableDirectories++;
      await visit(child, writable);
    }
  }

  for (const root of new Set([...writePaths, ...readPaths])) {
    for (const name of PROTECTED_NAMES) denied.add(join(root, name));
    await visit(root, writableRoots.has(root));
  }
  signal?.throwIfAborted();
  const writeDenyPaths = [...new Set(readOnly)].sort();
  for (const directory of writeDenyPaths)
    console.warn(
      `Sandbox directory scan reached ${directoryLimit} writable directories. Read-only subtree: ${directory}`,
    );
  return { denyPaths: [...denied].sort(), writeDenyPaths };
}
