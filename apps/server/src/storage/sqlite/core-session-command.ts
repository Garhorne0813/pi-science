import type { CreateSessionRequest, PiConfig } from "@pi-science/contracts";
import type {
  EntryScan,
  ForkOptions,
  ListReadOptions,
  SessionMetadata,
  StorageBranchScan,
  UsageScan,
  Write,
} from "@earendil-works/pi-agent-core";

export interface CoreSessionMetadata extends SessionMetadata {
  cwd: string;
  modifiedAt: number;
  nextSeq: number;
}

export const SESSION_CREATE_RECORD_TTL_MS = 24 * 60 * 60 * 1000;

export type CoreSessionInitialization = {
  config: Omit<PiConfig, "api_key">;
  approval: NonNullable<CreateSessionRequest["initialApproval"]>;
};

export type CoreCreationReceipt = {
  keyHash: string;
  initialization: CoreSessionInitialization;
  resumeSessionId?: string;
};

export interface CoreOwnership {
  purpose: "conversation" | "subagent" | "research" | "review";
  parentSessionId?: string;
}

type Address = { namespace: string; key: string };
export type CoreRead =
  | { action: "list" }
  | { action: "metadata" | "metadataAfterWrites" | "stats"; sessionId: string }
  | { action: "deliveries"; sessionId: string; ids: string[] }
  | { action: "entries"; sessionId: string; ids: string[] }
  | { action: "value" | "values"; sessionId: string; address: Address }
  | { action: "listElements"; sessionId: string; address: Address; options?: ListReadOptions }
  | { action: "branch" | "branchStructure"; sessionId: string; query: StorageBranchScan }
  | { action: "scanEntries"; sessionId: string; query: EntryScan }
  | { action: "usage"; sessionId: string; query: UsageScan };

export type CoreMutation =
  | {
      action: "create";
      sessionId: string;
      ownership: CoreOwnership;
      creationReceipt?: CoreCreationReceipt;
    }
  | { action: "openHidden"; sessionId: string; taskKey: string; ownership: CoreOwnership }
  | { action: "delete"; sessionId: string }
  | { action: "fork"; sessionId: string; options: ForkOptions & { id: string } }
  | { action: "commit"; sessionId: string; requestId: string; writes: Write[] };

export type CoreCommand = CoreRead | CoreMutation;

export function isCoreMutation(command: CoreCommand): command is CoreMutation {
  return (
    command.action === "create" ||
    command.action === "openHidden" ||
    command.action === "delete" ||
    command.action === "fork" ||
    command.action === "commit"
  );
}
