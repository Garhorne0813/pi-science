import { Worker } from "node:worker_threads";
import { parseCoreStorageCommand, type CoreStorageRequest } from "./worker/core-storage-bridge.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as ctx,
  JsonlSessionRepo,
  NodeExecutionEnv,
  branchTip,
  insertEntry,
  insertUsage,
  laneConfig,
  laneState,
  list,
  setValue,
  uuidv7,
  value,
  type Session,
} from "@earendil-works/pi-agent-core/node";
import { expect, it } from "vitest";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { AgentSessionRegistry } from "./agent-session-registry.js";
import { SqliteCoreSessionRepo } from "./sqlite-core-session-repo.js";

const listAddress = list<string>("fixture", "items");
const valueAddress = value<string>("fixture", "日本語/🌱");
const ids = {
  root: uuidv7(),
  compact: uuidv7(),
  tip: uuidv7(),
  alternate: uuidv7(),
  usage: uuidv7(),
};

async function seed(session: Session): Promise<void> {
  await session.createBranch("main", null, ctx);
  await session.mutate(
    (tx) =>
      tx.commit(
        [
          insertEntry({
            id: ids.root,
            parentId: null,
            type: "message",
            message: { role: "user", content: "original", timestamp: 42 },
          }),
          insertEntry({
            id: ids.compact,
            parentId: ids.root,
            type: "compaction",
            summary: "lossless fixture",
            retainedTail: [],
            tokensBefore: 80,
            fromHook: false,
          }),
          insertEntry({
            id: ids.tip,
            parentId: ids.compact,
            type: "custom",
            customType: "test",
            data: { ok: true },
          }),
          insertEntry({
            id: ids.alternate,
            parentId: ids.root,
            type: "custom",
            customType: "test",
            data: "different branch",
          }),
          setValue(branchTip("main"), ids.tip),
          setValue(laneConfig("main"), {
            model: { provider: "fixture", modelId: "fixture" },
            thinkingLevel: "off",
            activeToolNames: [],
          }),
          setValue(laneState("main"), {
            currentOperationId: null,
            lastOperationId: null,
            inbox: [],
          }),
          insertUsage({
            id: ids.usage,
            entryId: ids.root,
            adjustment: false,
            usage: {
              input: 20,
              output: 2,
              cacheRead: 1,
              cacheWrite: 0,
              reasoning: 1,
              totalTokens: 23,
              cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, total: 6 },
            },
          }),
        ],
        ctx,
      ),
    ctx,
  );
  await session.createBranch("alternate", ids.alternate, ctx);
  await session.setLabel(ids.root, "root", ctx);
  await session.setValue(valueAddress, "typed scalar", ctx);
  await session.appendList(listAddress, "a", ctx);
  await session.appendList(listAddress, "b", ctx);
}

async function projection(session: Session) {
  const branch = (await session.branch("main", ctx))!;
  const entries = await session.findEntries(undefined, ctx);
  return {
    entries: entries.map(({ timestamp: _timestamp, ...entry }) => entry),
    stats: await session.getStats(ctx),
    main: await branch.getTipId(ctx),
    alternate: await (await session.branch("alternate", ctx))?.getTipId(ctx),
    early: (await branch.findEntries({ order: "oldestFirst", stopAtId: ids.compact }, ctx)).map(
      ({ id }) => id,
    ),
    recent: (await branch.findEntries({ order: "newestFirst", stopAtId: ids.compact }, ctx)).map(
      ({ id }) => id,
    ),
    scalar: await session.getValue(valueAddress, ctx),
    prefix: await session.scanValues(value<string>("fixture", "日本語"), ctx),
    list: await session.readList(listAddress, { order: "desc", limit: 1 }, ctx),
    label: await session.getLabel(ids.root, ctx),
  };
}

it("matches JSONL Core projections and forks across a disk restart", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "sqlite-core-contract-")));
  const env = new NodeExecutionEnv({ cwd });
  const jsonl = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(cwd, "baseline") });
  const store = new SqliteStateStore({ path: join(cwd, "state.sqlite"), separateReader: true });
  const sqlite = new SqliteCoreSessionRepo(cwd, (command) => store.core(cwd, command));
  const reopened = new SqliteCoreSessionRepo(cwd, (command) => store.core(cwd, command));
  try {
    await store.start();
    const before = await jsonl.create({ cwd }, ctx);
    const current = await sqlite.create({ cwd });
    await seed(before);
    await seed(current);
    await current.close(ctx);
    await store.close();
    await store.start();

    const after = await reopened.open(current.metadata);
    expect(await projection(after)).toEqual(await projection(before));
    const expectedBranch = await jsonl.fork(
      before.metadata,
      { scope: "branch", branch: "main", entryId: ids.tip, position: "before" },
      ctx,
    );
    const forked = await reopened.fork(after.metadata, {
      scope: "branch",
      branch: "main",
      entryId: ids.tip,
      position: "before",
    });
    expect(await projection(forked)).toEqual(await projection(expectedBranch));
    const expectedTree = await jsonl.fork(before.metadata, { scope: "tree" }, ctx);
    const cloned = await reopened.fork(after.metadata, { scope: "tree" });
    expect(await projection(cloned)).toEqual(await projection(expectedTree));

    await reopened.delete(after.metadata, ctx);
    await expect(reopened.open(after.metadata)).rejects.toThrow("not found");
    expect(await new AgentSessionRegistry(store).get(cwd, after.metadata.id)).toMatchObject({
      state: "deleted",
    });
    await expect(reopened.create({ id: after.metadata.id })).rejects.toThrow();
    expect(await store.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    await reopened.close(ctx);
    await sqlite.close(ctx);
    await jsonl.close(ctx);
    await env.cleanup(ctx);
    await store.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);

it("replays only the same commit and rolls back the entire entry/value update on a bad parent", async () => {
  const store = new SqliteStateStore({ path: ":memory:" });
  const cwd = process.cwd();
  const repo = new SqliteCoreSessionRepo(cwd, (command) => store.core(cwd, command));
  try {
    await store.start();
    const session = await repo.create({});
    const sessionId = session.metadata.id;
    const requestId = uuidv7();
    const first = {
      action: "commit" as const,
      sessionId,
      requestId,
      writes: [setValue(valueAddress, "original")],
    };
    const accepted = await store.core(cwd, first);
    expect(await store.core(cwd, first)).toEqual(accepted);
    await expect(
      store.core(cwd, { ...first, writes: [setValue(valueAddress, "different")] }),
    ).rejects.toThrow("different writes");
    await expect(
      store.core(cwd, {
        ...first,
        requestId: uuidv7(),
        writes: [
          setValue(valueAddress, "must roll back"),
          insertEntry({ id: uuidv7(), type: "custom", customType: "test", parentId: "missing" }),
        ],
      }),
    ).rejects.toThrow("Missing parent");
    expect(await session.getValue(valueAddress, ctx)).toMatchObject({ value: "original", seq: 1 });
    expect((await repo.metadata(sessionId))?.nextSeq).toBe(2);
  } finally {
    await repo.close(ctx);
    await store.close();
  }
});

it.each([false, true])(
  "reconciles a Core commit after an IPC reply is lost (both replies lost: %s)",
  async (loseBoth) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-science-core-ack-")));
    const store = new SqliteStateStore({ path: join(cwd, "state.sqlite"), separateReader: true });
    const commits: string[] = [];
    let writerReads = 0;
    let worker: Worker | undefined;
    try {
      await store.start();
      worker = new Worker(
        new URL("../../storage/sqlite/test-fixtures/core-ack-worker.ts", import.meta.url),
        {
          execArgv: ["--import", import.meta.resolve("tsx/esm")],
          workerData: { cwd, loseBoth },
        },
      );
      const child = worker;
      const done = new Promise<unknown>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Core IPC test worker exited early")));
        child.on("message", (message: CoreStorageRequest | { done: true }) => {
          if ("done" in message) {
            resolve(message);
            return;
          }
          void (async () => {
            const command = parseCoreStorageCommand(message.command);
            if (command.action === "metadataAfterWrites") writerReads++;
            const value = await store.core(cwd, command);
            if (command.action === "commit") {
              commits.push(command.requestId);
              if (commits.length === 1 || (loseBoth && commits.length === 2)) return;
            }
            child.postMessage({ type: "core_storage_result", id: message.id, result: { value } });
          })().catch(reject);
        });
      });
      expect(await done).toMatchObject({
        fenced: loseBoth,
        entries: ["original"],
        setting: { value: "next", seq: 2 },
        nextSeq: 3,
      });
      expect(writerReads).toBe(loseBoth ? 1 : 0);
      expect(commits).toHaveLength(3);
      expect(commits[0]).toBe(commits[1]);
      expect(commits[1]).not.toBe(commits[2]);
    } finally {
      await worker?.terminate();
      await store.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  20_000,
);

it.each(["visible", "absent"] as const)(
  "recovers a Core commit whose first IPC reply is outcome-unknown (%s)",
  async (mode) => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-science-core-ioerr-")));
    const store = new SqliteStateStore({ path: join(cwd, "state.sqlite"), separateReader: true });
    const commits: string[] = [];
    let worker: Worker | undefined;
    try {
      await store.start();
      worker = new Worker(
        new URL("../../storage/sqlite/test-fixtures/core-ack-worker.ts", import.meta.url),
        {
          execArgv: ["--import", import.meta.resolve("tsx/esm")],
          workerData: { cwd, loseBoth: false },
        },
      );
      const child = worker;
      const done = new Promise<unknown>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Core IPC test worker exited early")));
        child.on("message", (message: CoreStorageRequest | { done: true }) => {
          if ("done" in message) {
            resolve(message);
            return;
          }
          void (async () => {
            const command = parseCoreStorageCommand(message.command);
            if (command.action === "commit" && commits.length === 0) {
              commits.push(command.requestId);
              // A commit-sync failure may leave the write durable. The Worker
              // must retry with the same request ID and reconcile the receipt.
              if (mode === "visible") await store.core(cwd, command);
              child.postMessage({
                type: "core_storage_result",
                id: message.id,
                result: {
                  error: "Core commit outcome is unknown (SQLITE_IOERR)",
                  outcomeUnknown: true,
                },
              });
              return;
            }
            if (command.action === "commit") commits.push(command.requestId);
            const value = await store.core(cwd, command);
            child.postMessage({ type: "core_storage_result", id: message.id, result: { value } });
          })().catch(reject);
        });
      });
      expect(await done).toMatchObject({
        fenced: false,
        entries: ["original"],
        setting: { value: "next", seq: 2 },
        nextSeq: 3,
      });
      expect(commits).toHaveLength(3);
      expect(commits[0]).toBe(commits[1]);
      expect(commits[1]).not.toBe(commits[2]);
      // The retry reuses the original receipt instead of appending a second entry.
      expect(await store.all("SELECT count(*) AS count FROM core_commits")).toEqual([{ count: 2 }]);
    } finally {
      await worker?.terminate();
      await store.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  20_000,
);
