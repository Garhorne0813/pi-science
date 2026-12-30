import { sessionPolicy } from "./session-approval.js";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalDirectory, identifyPolicy, type SandboxPolicy } from "./policy-primitives.js";
import { scanSandboxPaths } from "./filesystem-scan.js";
import { runtimeReadPolicy, runtimeReadPolicyId } from "./read-grants.js";

export {
  canonicalDirectory,
  identifyPolicy,
  isSensitiveWorkspaceName,
  isWithin,
  type SandboxPolicy,
} from "./policy-primitives.js";
import { applySandboxProfile, type SandboxProfile } from "./profiles.js";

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
