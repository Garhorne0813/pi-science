import type { NetworkTransport } from "./network-grant-state.js";
import { sessionPolicy } from "./session-approval.js";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalDirectory } from "./path-policy.js";
import { scanSandboxPaths } from "./filesystem-scan.js";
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
    ...(mode === "required" ? await scanSandboxPaths([], [cwd], { signal }) : { denyPaths: [] }),
    network: { mode: "none" },
    ...(environmentRevision ? { environmentRevision } : {}),
  });
  return identifyPolicy(
    await sessionPolicy(
      mode === "required" ? await applySandboxProfile(policy, profile, { signal }) : policy,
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
