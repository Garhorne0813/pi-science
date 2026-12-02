import {
  BACKGROUND_CONTEXT,
  StorageBackedSession,
  prepareStorageCommit,
  validateCommittedWrites,
  uuidv7,
  type Entry,
  type SessionMetadata,
  type Storage,
  type Value,
} from "@earendil-works/pi-agent-core";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { normalizeContext, type AssistantMessage, type UserMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";

function outsideSpike(): never {
  throw new Error("Operation is outside the SQLite Core spike contract");
}

/** Deliberately limited to entries and typed values, using one writable Core handle. */
function fixtureStorage(store: SqliteStateStore, scope: string, id: string): Storage {
  const key = [scope, id];
  const readEntries = async () =>
    (
      await store.all<{ payload: string }>(
        "SELECT payload FROM spike_entries WHERE scope = ? AND session_id = ? ORDER BY seq",
        key,
      )
    ).map(({ payload }) => JSON.parse(payload) as Entry);
  return {
    async commit(writes) {
      const current = await store.get<{ seq: number }>(
        "SELECT seq FROM spike_sessions WHERE scope = ? AND id = ?",
        key,
      );
      if (!current) throw new Error("Unknown Core spike session");
      const existingEntries = await readEntries();
      const entries = new Set(existingEntries.map((entry) => entry.id));
      const prepared = prepareStorageCommit(writes, current.seq + 1, Date.now());
      validateCommittedWrites(prepared.writes, prepared.result.firstSeq, {
        hasEntryId: (entryId) => entries.has(entryId),
        hasEntryOrUsageId: (entryId) => entries.has(entryId),
      });
      await store.batch([
        ...prepared.writes.map((write) => {
          if (write.kind === "entry") {
            const { kind: _kind, ...entry } = write;
            return {
              sql: "INSERT INTO spike_entries VALUES (?, ?, ?, ?, ?)",
              params: [...key, entry.id, entry.seq, JSON.stringify(entry)],
            };
          }
          if (write.kind === "value" && write.op === "set") {
            return {
              sql: `INSERT INTO spike_values VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (scope, session_id, namespace, key)
                DO UPDATE SET seq = excluded.seq, payload = excluded.payload`,
              params: [...key, write.namespace, write.key, write.seq, JSON.stringify(write.value)],
            };
          }
          return outsideSpike();
        }),
        {
          sql: "UPDATE spike_sessions SET seq = ? WHERE scope = ? AND id = ?",
          params: [current.seq + prepared.writes.length, ...key],
        },
      ]);
      return { ...prepared.result, stats: statsFor(await readEntries()) };
    },
    async getEntries(ids) {
      return new Map(
        (await readEntries())
          .filter((entry) => ids.includes(entry.id))
          .map((entry) => [entry.id, entry]),
      );
    },
    async getValue<T>(address: Value<T>) {
      const row = await store.get<{ seq: number; payload: string }>(
        "SELECT seq, payload FROM spike_values WHERE scope = ? AND session_id = ? AND namespace = ? AND key = ?",
        [...key, address.namespace, address.key],
      );
      return row ? { address, seq: row.seq, value: JSON.parse(row.payload) as T } : undefined;
    },
    scanValues: outsideSpike,
    readList: outsideSpike,
    scanBranch: outsideSpike,
    scanBranchStructure: outsideSpike,
    scanEntries: outsideSpike,
    scanUsage: outsideSpike,
    getStats: async () => statsFor(await readEntries()),
    close: () => Promise.resolve(),
  };
}

function statsFor(entries: Entry[]) {
  return {
    messageCount: entries.filter((entry) => entry.type === "message").length,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

async function verifySqliteCore(
  makeAssistant: (user: UserMessage) => AssistantMessage | Promise<AssistantMessage>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-science-core-spike-"));
  const options = { path: join(directory, "state.sqlite"), separateReader: true };
  const store = new SqliteStateStore(options);
  const reopenedStore = new SqliteStateStore(options);
  const context = BACKGROUND_CONTEXT;
  const scope = "test-location";
  try {
    await store.start();
    expect(store.diagnostics().journal_mode).toBe("wal");
    await store.batch([
      {
        sql: `CREATE TABLE spike_sessions (
        scope TEXT, id TEXT, metadata TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (scope, id)
      ) STRICT`,
      },
      {
        sql: `CREATE TABLE spike_entries (
        scope TEXT, session_id TEXT, id TEXT, seq INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (scope, session_id, id), UNIQUE (scope, session_id, seq),
        FOREIGN KEY (scope, session_id) REFERENCES spike_sessions(scope, id)
      ) STRICT`,
      },
      {
        sql: `CREATE TABLE spike_values (
        scope TEXT, session_id TEXT, namespace TEXT, key TEXT, seq INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (scope, session_id, namespace, key),
        FOREIGN KEY (scope, session_id) REFERENCES spike_sessions(scope, id)
      ) STRICT`,
      },
    ]);
    const metadata = { id: uuidv7(), createdAt: Date.now(), storageVersion: 4 };
    await store.run("INSERT INTO spike_sessions VALUES (?, ?, ?, 0)", [
      scope,
      metadata.id,
      JSON.stringify(metadata),
    ]);
    const session = new StorageBackedSession(metadata, fixtureStorage(store, scope, metadata.id));
    const main = await session.createBranch("main", null, context);
    const first = await main.appendCustomEntry("checkpoint", { text: "before fork" }, context);
    const side = await session.createBranch("side", first, context);
    const sideTip = await side.appendCustomEntry("checkpoint", { text: "side branch" }, context);
    const mainTip = await main.appendCustomEntry("checkpoint", { text: "main branch" }, context);
    const user: UserMessage = {
      role: "user",
      content: "Reply with the single word SQLite.",
      timestamp: 1000,
    };
    const userId = await side.appendMessage(user, context);
    const assistant = await makeAssistant(user);
    const assistantId = await side.appendMessage(assistant, context);
    await session.close(context);
    await store.close();

    await reopenedStore.start();
    const row = await reopenedStore.get<{ metadata: string }>(
      "SELECT metadata FROM spike_sessions WHERE scope = ? AND id = ?",
      [scope, metadata.id],
    );
    expect(row).not.toBeNull();
    const saved = JSON.parse(row!.metadata) as SessionMetadata;
    const reopened = new StorageBackedSession(
      saved,
      fixtureStorage(reopenedStore, scope, saved.id),
    );
    expect(await (await reopened.branch("main", context))?.getTipId(context)).toBe(mainTip);
    expect(await (await reopened.branch("side", context))?.getTipId(context)).toBe(assistantId);
    expect(await reopened.getEntry(first, context)).toMatchObject({
      id: first,
      parentId: null,
      type: "custom",
      customType: "checkpoint",
      data: { text: "before fork" },
    });
    expect(await reopened.getEntry(mainTip, context)).toMatchObject({ parentId: first });
    expect(await reopened.getEntry(sideTip, context)).toMatchObject({ parentId: first });
    expect(await reopened.getEntry(userId, context)).toMatchObject({
      id: userId,
      type: "message",
      parentId: sideTip,
    });
    expect(await reopened.getEntry(assistantId, context)).toMatchObject({
      id: assistantId,
      type: "message",
      parentId: userId,
    });
    const savedEntries = await reopened.getEntries([userId, assistantId], context);
    for (const [id, message] of [
      [userId, user],
      [assistantId, assistant],
    ] as const) {
      const entry = savedEntries.get(id);
      expect(entry?.type === "message" ? entry.message : undefined).toEqual(message);
    }
    expect((await reopened.getStats(context)).messageCount).toBe(2);
    await reopened.close(context);
  } finally {
    await store.close();
    await reopenedStore.close();
    await rm(directory, { recursive: true, force: true });
  }
}

it("reopens Core messages, custom entries and independent branch tips from SQLite", async () => {
  await verifySqliteCore(() => ({
    role: "assistant",
    content: [{ type: "text", text: "SQLite" }],
    api: "openai-completions",
    provider: "fixture",
    model: "offline",
    usage: statsFor([]).usage,
    stopReason: "stop",
    timestamp: 2000,
  }));
});

it.skipIf(process.env.PI_SCIENCE_DEEPSEEK_LIVE_TEST !== "1")(
  "persists and reopens a real DeepSeek Flash response as a Core message",
  async () => {
    const model = builtinModels().getModel("deepseek", "deepseek-flash");
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (model?.api !== "openai-completions" || !apiKey)
      throw new Error("DeepSeek Flash and DEEPSEEK_API_KEY are required");
    await verifySqliteCore(async (user) => {
      const assistant = await streamSimple(
        { ...model, api: "openai-completions" },
        normalizeContext({ messages: [user] }),
        {
          apiKey,
          maxTokens: 32,
          maxRetries: 0,
          signal: AbortSignal.timeout(30_000),
        },
      ).result();
      expect(assistant).toMatchObject({ model: "deepseek-flash", stopReason: "stop" });
      return assistant;
    });
  },
  45_000,
);
