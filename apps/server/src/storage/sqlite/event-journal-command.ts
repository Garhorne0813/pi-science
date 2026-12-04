export interface JournalEvent {
  event: string | null;
  id: string | null;
  data: string;
  created_at: string;
}

export interface TurnArtifactItem {
  path: string;
  kind: string;
  mime: string;
  size: number;
  artifactId?: string;
  version?: number;
}

export interface TurnArtifactRecord {
  turn_id: string;
  session_id: string;
  assistant_message_id: string | null;
  ended_at: string;
  artifacts: TurnArtifactItem[];
  turn_ordinal?: number | null;
}

export interface TurnBaselineEntry {
  path: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface TurnLifecycleState {
  operationId: string;
  baseline: TurnBaselineEntry[] | null;
  turnId: string;
  turnOrdinal?: number;
  completed: boolean;
  started: boolean;
}

export interface EventRetention {
  maxBytes: number;
  targetBytes: number;
  maxRecords: number;
  maxRecordBytes: number;
}

export type EventPublishResult =
  | { outcome: "committed"; event: JournalEvent }
  | { outcome: "cancelled" | "duplicate" };

export type EventReplay =
  | { outcome: "ok"; events: JournalEvent[] }
  | { outcome: "missing" | "limit" };

export type EventCommand =
  | { action: "fence" | "latest" | "sequence" | "turns" | "nextTurn" }
  | { action: "replay"; cursor: string | null; limit?: number }
  | { action: "addTurn"; turn: TurnArtifactRecord }
  | { action: "turnState" | "discardTurn" | "completeTurn"; operationId: string }
  | { action: "prepareTurn"; operationId: string; baseline: TurnBaselineEntry[] | null }
  | { action: "startTurn"; operationId: string; turnId?: string; turnOrdinal?: number }
  | {
      action: "publish";
      epoch: string | null;
      event: JournalEvent;
      retention: EventRetention;
      allocate: boolean;
      publishId?: string;
      guard?: { expectedEpoch: string | null; decision: Int32Array };
      turn?: TurnArtifactRecord;
    };

export function readsEventJournal(command: EventCommand): boolean {
  return (
    command.action === "latest" ||
    command.action === "sequence" ||
    command.action === "replay" ||
    command.action === "turns" ||
    command.action === "turnState" ||
    command.action === "nextTurn"
  );
}
