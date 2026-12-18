import type { NetworkTransport } from "./network-grant-state.js";
import { sessionPolicy } from "./session-approval.js";
import { createHash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { canonicalDirectory, isSensitiveWorkspaceName } from "./path-policy.js";
import { runtimeReadPolicy, runtimeReadPolicyId } from "./read-grants.js";

export { canonicalDirectory, isSensitiveWorkspaceName, isWithin } from "./path-policy.js";
import { applySandboxProfile, type SandboxProfile } from "./profiles.js";

/** Internal server policy. Never deserialize this type from tool/HTTP parameters. */
export interface SandboxPolicy {
  id: string;
  mode: "required" | "trusted-host";
  scope: "workspace" | "confined" | "candidate";
  cwd: string;
  readPaths: string[];
  writePaths: string[];
  denyPaths: string[];
  writeDenyPaths?: string[];
  network:
    | { mode: "none" }
    | {
        mode: "allowlist";
        allowedDomains: string[];
        httpsOnlyDomains?: string[];
        httpOnlyDomains?: string[];
        preset?: "shared-analysis";
        deniedDomains: string[];
        urlRules?: Array<{
          host: string;
          port: number;
          transport: NetworkTransport;
          decision: "allow" | "deny";
        }>;
      };
  profile?: SandboxProfile;
  profilePolicyId?: string;
  hostGrantRevision?: { file: string; revision: number };
  environmentRevision?: string;
  operatorReadPolicyId?: string;
  owner?: string;
  approval?: { sessionId: string; revision: number };
  executionGrant?: {
    id: string;
    sources: Array<{ path: string; sha256: string }>;
    deadline: number;
    budget: { path: string; nodeId: string; ownerHash: string };
  };
}
// Bound outstanding metadata requests rather than serializing one filesystem
// round trip per file or queuing an entire large tree. Never cache metadata:
// even an unchanged directory can contain a file whose link count changed.
const PROTECTED_PATH_STAT_BATCH = 32;

/** Enumerate protected paths instead of assuming a broad workspace read grant hides secrets.
 * Reject aliases/hardlinks: a second name for a protected inode must not reopen it. */
export async function protectedPaths(
  cwd: string,
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<string[]> {
  // Include absent control paths too. srt creates deny-write placeholders at startup;
  // those placeholders must not change a persistent kernel's policy identity.
  const denied: string[] = [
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
  ].map((name) => join(cwd, name));
  let count = 0;
  const visit = async (directory: string): Promise<void> => {
    signal.throwIfAborted();
    const entries: string[] = [];
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      if (++count > 100_000) throw new Error("Workspace too large to establish sandbox policy");
      entries.push(entry.name);
    }
    for (let offset = 0; offset < entries.length; offset += PROTECTED_PATH_STAT_BATCH) {
      signal.throwIfAborted();
      const batch = await Promise.all(
        entries.slice(offset, offset + PROTECTED_PATH_STAT_BATCH).map(async (name) => {
          const path = join(directory, name);
          return {
            path,
            info: isSensitiveWorkspaceName(name) ? undefined : await lstat(path),
          };
        }),
      );
      for (const { path, info } of batch) {
        if (
          !info ||
          info.isSymbolicLink() ||
          (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))
        ) {
          denied.push(path);
          continue;
        }
        if (info.isDirectory()) await visit(path);
      }
    }
  };
  await visit(cwd);
  return [...new Set(denied)].sort();
}
export async function workspacePolicy(
  cwd: string,
  environmentRevision?: string,
  profile: SandboxProfile = "analysis",
  sessionId?: string,
  signal?: AbortSignal,
): Promise<SandboxPolicy> {
  const mode = operatorExecutionMode();
  // Native compatibility accepts OS-normalized paths. Required execution still
  // rejects every linked component, including junctions and directory aliases.
  cwd = mode === "required" ? await canonicalDirectory(cwd) : await realpath(resolve(cwd));
  const policy = identifyPolicy({
    mode,
    scope: "workspace",
    cwd,
    readPaths: [cwd],
    writePaths: [cwd],
    denyPaths:
      mode === "required"
        ? await protectedPaths(
            cwd,
            signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : undefined,
          )
        : [],
    network: { mode: "none" },
    ...(environmentRevision ? { environmentRevision } : {}),
  });
  return identifyPolicy(
    await sessionPolicy(
      mode === "required" ? await applySandboxProfile(policy, profile) : policy,
      sessionId,
    ),
  );
}
export function identifyPolicy(policy: Omit<SandboxPolicy, "id">): SandboxPolicy {
  const { id: _oldId, ...content } = policy as SandboxPolicy;
  return Object.freeze({
    ...content,
    id: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
  });
}
/** Only the service operator's environment selects host execution. Absence means fail closed. */
export function operatorExecutionMode(): SandboxPolicy["mode"] {
  const mode = process.env.PI_SCIENCE_EXECUTION_MODE ?? "required";
  if (mode !== "required" && mode !== "trusted-host")
    throw new Error("Invalid operator execution mode");
  return mode;
}

/** Bind the effective operator policy before recording/using a kernel policy.
 * Reusing an already-bound admission after a config change must fail closed. */
export async function bindRuntimeReadPolicy(policy: SandboxPolicy): Promise<SandboxPolicy> {
  if (policy.mode !== "required") return policy;
  if (process.env.PI_SCIENCE_SANDBOX_READ_POLICY === undefined && !policy.operatorReadPolicyId)
    return policy;
  const id = runtimeReadPolicyId(await runtimeReadPolicy());
  if (policy.operatorReadPolicyId && policy.operatorReadPolicyId !== id)
    throw new Error("Operator read policy changed after admission");
  return identifyPolicy({ ...policy, operatorReadPolicyId: id });
}
