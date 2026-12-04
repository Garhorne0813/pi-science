import { randomUUID } from "node:crypto";
import {
  StorageBackedSession,
  uuidv7,
  type CommitResult,
  type Entry,
  type EntryScan,
  type EntryStructure,
  type ForkOptions,
  type ListElement,
  type ListReadOptions,
  type Session,
  type SessionRepo,
  type SessionStats,
  type Storage,
  type StorageBranchScan,
  type StoredValue,
  type UsageRow,
  type UsageScan,
  type Value,
  type ValueList,
  type Write,
} from "@earendil-works/pi-agent-core";
import type {
  CoreCommand,
  CoreOwnership,
  CoreSessionMetadata,
} from "../../storage/sqlite/core-session-command.js";

export type RequestCoreSession = <T>(command: CoreCommand) => Promise<T>;

/** A dispatched Core operation might have reached the writer without an acknowledgement. */
export class CoreStorageOutcomeUnknownError extends Error {}

type CoreCreateOptions = {
  id?: string;
  cwd?: string;
  parentSessionId?: string;
  purpose?: CoreOwnership["purpose"];
};

class SqliteCoreStorage implements Storage {
  private outcomeUnknown = false;
  constructor(
    private readonly sessionId: string,
    private readonly request: RequestCoreSession,
    private readonly invalidate: () => void,
  ) {}

  async commit(writes: Write[]): Promise<CommitResult> {
    if (this.outcomeUnknown)
      throw new CoreStorageOutcomeUnknownError("Reopen the Core session before committing again");
    const command = {
      action: "commit" as const,
      sessionId: this.sessionId,
      requestId: randomUUID(),
      writes,
    };
    try {
      return await this.request<CommitResult>(command);
    } catch (error) {
      if (!(error instanceof CoreStorageOutcomeUnknownError)) throw error;
    }
    try {
      // The worker uses the same request ID for receipt lookup. A new transport
      // correlation ID lets it ignore any late response to the first attempt.
      return await this.request<CommitResult>(command);
    } catch (error) {
      this.outcomeUnknown = true;
      this.invalidate();
      throw new CoreStorageOutcomeUnknownError(
        "Core commit outcome could not be recovered; reopen the session",
        { cause: error },
      );
    }
  }

  async getEntries(ids: string[]): Promise<Map<string, Entry>> {
    const entries = await this.request<Entry[]>({
      action: "entries",
      sessionId: this.sessionId,
      ids,
    });
    return new Map(entries.map((entry) => [entry.id, entry]));
  }

  async getValue<T>(address: Value<T>): Promise<StoredValue<T> | undefined> {
    const result = await this.request<StoredValue<T> | null>({
      action: "value",
      sessionId: this.sessionId,
      address,
    });
    return result ?? undefined;
  }

  scanValues<T>(address: Value<T>): Promise<StoredValue<T>[]> {
    return this.request({ action: "values", sessionId: this.sessionId, address });
  }

  readList<T>(address: ValueList<T>, options?: ListReadOptions): Promise<ListElement<T>[]> {
    return this.request({ action: "listElements", sessionId: this.sessionId, address, options });
  }

  scanBranch(query: StorageBranchScan): Promise<Entry[]> {
    return this.request({ action: "branch", sessionId: this.sessionId, query });
  }

  scanBranchStructure(query: StorageBranchScan): Promise<EntryStructure[]> {
    return this.request({ action: "branchStructure", sessionId: this.sessionId, query });
  }

  scanEntries(query: EntryScan): Promise<Entry[]> {
    return this.request({ action: "scanEntries", sessionId: this.sessionId, query });
  }

  scanUsage(query: UsageScan): Promise<UsageRow[]> {
    return this.request({ action: "usage", sessionId: this.sessionId, query });
  }

  getStats(): Promise<SessionStats> {
    return this.request({ action: "stats", sessionId: this.sessionId });
  }

  async close(): Promise<void> {}
}

export class SqliteCoreSessionRepo implements SessionRepo<CoreSessionMetadata, CoreCreateOptions> {
  private readonly sessions = new Map<string, Session<CoreSessionMetadata>>();
  private readonly fenced = new Set<string>();
  private closed = false;

  constructor(
    private readonly workspace: string,
    private readonly request: RequestCoreSession,
  ) {}

  async create(options: CoreCreateOptions): Promise<Session<CoreSessionMetadata>> {
    this.assertOpen();
    this.assertWorkspace(options.cwd ?? this.workspace);
    const metadata = await this.request<CoreSessionMetadata>({
      action: "create",
      sessionId: options.id ?? uuidv7(),
      ownership: {
        purpose: options.purpose ?? "conversation",
        parentSessionId: options.parentSessionId,
      },
    });
    return this.openMetadata(metadata);
  }

  metadata(sessionId: string): Promise<CoreSessionMetadata | null> {
    this.assertOpen();
    return this.request({ action: "metadata", sessionId });
  }

  async open(metadata: CoreSessionMetadata): Promise<Session<CoreSessionMetadata>> {
    this.assertWorkspace(metadata.cwd);
    this.assertOpen();
    const current = await this.request<CoreSessionMetadata | null>({
      action: this.fenced.has(metadata.id) ? "metadataAfterWrites" : "metadata",
      sessionId: metadata.id,
    });
    if (!current) throw new Error("Core session not found");
    this.fenced.delete(metadata.id);
    return this.openMetadata(current);
  }

  list(): Promise<CoreSessionMetadata[]> {
    this.assertOpen();
    return this.request({ action: "list" });
  }

  async delete(
    metadata: CoreSessionMetadata,
    context: Parameters<Session["close"]>[0],
  ): Promise<void> {
    this.assertOpen();
    this.assertWorkspace(metadata.cwd);
    await this.sessions.get(metadata.id)?.close(context);
    await this.request({ action: "delete", sessionId: metadata.id });
  }

  async fork(
    source: CoreSessionMetadata,
    options: ForkOptions,
  ): Promise<Session<CoreSessionMetadata>> {
    this.assertOpen();
    this.assertWorkspace(source.cwd);
    const metadata = await this.request<CoreSessionMetadata>({
      action: "fork",
      sessionId: source.id,
      options: { ...options, id: options.id ?? uuidv7() },
    });
    return this.openMetadata(metadata);
  }

  async close(context: Parameters<Session["close"]>[0]): Promise<void> {
    this.closed = true;
    await Promise.all([...this.sessions.values()].map((session) => session.close(context)));
  }

  private openMetadata(metadata: CoreSessionMetadata): Session<CoreSessionMetadata> {
    this.assertOpen();
    // The runtime owns a single mutable handle per session. Server projections
    // get their own, read-only transport.
    const open = this.sessions.get(metadata.id);
    if (open) return open;
    const forget = () => {
      if (this.sessions.get(metadata.id) === session) this.sessions.delete(metadata.id);
    };
    const session = new StorageBackedSession(
      metadata,
      new SqliteCoreStorage(metadata.id, this.request, () => {
        this.fenced.add(metadata.id);
        forget();
      }),
      { onClose: forget },
    );
    this.sessions.set(metadata.id, session);
    return session;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Core repository is closed");
  }

  private assertWorkspace(workspace: string): void {
    if (workspace !== this.workspace)
      throw new Error("Core session belongs to a different workspace");
  }
}
