import { access } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { delimiter, join } from "node:path";

export const windowsWorkspaceWriter = fileURLToPath(
  new URL("../../../dist/native/workspace-writer-windows.exe", import.meta.url),
);

// The launcher owns a named Job Object and assigns the child atomically. On
// recovery any error other than a confirmed missing Job Object keeps the fence.
export function windowsWriterMayBeAlive(id: string): boolean {
  return (
    spawnSync(windowsWorkspaceWriter, ["--probe", id], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 1_000,
    }).status !== 1
  );
}

export function windowsProcessIdentity(pid: number): string | null {
  const result = spawnSync(windowsWorkspaceWriter, ["--identity", String(pid)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    timeout: 1_000,
  });
  const ticks = result.stdout?.trim();
  return result.status === 0 && ticks && /^\d+$/.test(ticks) ? ticks : null;
}

export async function findWindowsBash(): Promise<string> {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]];
  const candidates = [
    ...roots.flatMap((root) => (root ? [join(root, "Git", "bin", "bash.exe")] : [])),
    ...(process.env.PATH ?? "")
      .split(delimiter)
      .filter(Boolean)
      .map((root) => join(root, "bash.exe")),
  ];
  for (const candidate of candidates) {
    if (/\\(?:system32|syswow64)\\bash\.exe$/i.test(candidate)) continue;
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next Git Bash installation.
    }
  }
  throw new Error("Git Bash is required for managed Windows Bash execution");
}
