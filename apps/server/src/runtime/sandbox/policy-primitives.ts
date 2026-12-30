import { createHash } from "node:crypto";
import type { NetworkTransport } from "./network-grant-state.js";
import type { SandboxProfile } from "./profiles.js";

export { canonicalDirectory, isSensitiveWorkspaceName, isWithin } from "./path-policy.js";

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
export function identifyPolicy(policy: Omit<SandboxPolicy, "id">): SandboxPolicy {
  const { id: _oldId, ...content } = policy as SandboxPolicy;
  return Object.freeze({
    ...content,
    id: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
  });
}
