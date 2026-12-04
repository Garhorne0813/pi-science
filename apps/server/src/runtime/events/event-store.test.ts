import { ConversationEventHub } from "./conversation-event-hub.js";
import { DurableTurnLifecycle } from "../artifacts/turn-lifecycle.js";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableEventStore, parseSseBlock, type SseEventRecord } from "./event-store.js";
import { InMemorySqliteStateStore, SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { TurnArtifactRepository } from "../artifacts/turn-artifact-repository.js";

const cleanup: string[] = [];
let database: InMemorySqliteStateStore;

beforeEach(async () => {
  database = new InMemorySqliteStateStore();
  await database.start();
});

afterEach(async () => {
  await database.close();
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
  const cwd = join(
    tmpdir(),
    `pi-science-event-workspace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  cleanup.push(cwd);
  await mkdir(join(cwd, ".pi-science", "events"), { recursive: true });
  return realpath(cwd);
}

function record(id: string, createdAt: string, text: string): SseEventRecord {
  return { event: "message.delta", id, data: JSON.stringify({ text }), created_at: createdAt };
}

describe("durable conversation event replay", () => {
  it("parses CRLF framed SSE without retaining carriage returns", () => {
    expect(
      parseSseBlock("id: epoch:1\r\nevent: message.delta\r\ndata: first\r\ndata: second\r\n"),
    ).toMatchObject({
      id: "epoch:1",
      event: "message.delta",
      data: "first\nsecond",
    });
  });

  it("terminates replay when the durable stream crosses an epoch boundary", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const sessionId = "session-epoch";
    await store.append(cwd, sessionId, record("epoch-a:1", "2026-07-23T00:00:00.000Z", "old"));
    await store.append(cwd, sessionId, record("epoch-b:1", "2026-07-23T00:00:01.000Z", "new"));
    await store.append(cwd, sessionId, record("epoch-b:2", "2026-07-23T00:00:02.000Z", "newer"));

    const replay = await store.readAfter(cwd, sessionId, "epoch-a:1");
    expect(replay).toHaveLength(1);
    expect(replay[0]?.event).toBe("stream.gap");
    expect(JSON.parse(replay[0]!.data)).toMatchObject({
      type: "stream.gap",
      reason: "epoch_changed",
      requestedCursor: "epoch-a:1",
      observedEpoch: "epoch-b",
    });
    expect(replay[0]?.data).not.toContain("newer");
  });

  it("orders sequence numbers within one epoch before wall-clock timestamps", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    await store.append(
      cwd,
      "session-clock",
      record("epoch-clock:2", "2026-07-23T00:00:00.000Z", "second"),
    );
    await store.append(
      cwd,
      "session-clock",
      record("epoch-clock:1", "2026-07-23T00:00:10.000Z", "first"),
    );
    expect((await store.readAfter(cwd, "session-clock")).map((item) => item.id)).toEqual([
      "epoch-clock:1",
      "epoch-clock:2",
    ]);
  });

  it("preserves append order for different epochs created in the same millisecond", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const createdAt = "2026-07-23T00:00:00.000Z";
    await store.append(cwd, "session-epoch-tie", record("z-old:1", createdAt, "old"));
    await store.append(cwd, "session-epoch-tie", record("a-new:1", createdAt, "new"));

    expect((await store.readAfter(cwd, "session-epoch-tie")).map((item) => item.id)).toEqual([
      "z-old:1",
      "a-new:1",
    ]);
  });

  it("fences an invalid cursor without replaying ordinary events", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    await store.append(cwd, "session", record("epoch:1", "2026-07-23T00:00:01.000Z", "one"));
    const [gap] = await store.readAfter(cwd, "session", "1");
    expect(JSON.parse(gap!.data)).toMatchObject({ reason: "invalid_cursor" });
  });

  it("emits a stream gap instead of blindly replaying deltas for a missing cursor", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    await store.append(
      cwd,
      "session-gap",
      record("epoch-gap:9", "2026-07-23T00:00:00.000Z", "unsafe delta"),
    );
    const replay = await store.readAfter(cwd, "session-gap", "epoch-gap:1");
    expect(replay).toHaveLength(1);
    expect(replay[0]?.event).toBe("stream.gap");
    expect(JSON.parse(replay[0]!.data)).toMatchObject({
      type: "stream.gap",
      requestedCursor: "epoch-gap:1",
    });
    expect(replay[0]?.data).not.toContain("unsafe delta");
  });

  it("emits a stream gap instead of replaying past a sequence hole", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const sessionId = "session-hole";
    await store.append(cwd, sessionId, record("epoch-hole:1", "2026-07-23T00:00:00.000Z", "first"));
    await store.append(
      cwd,
      sessionId,
      record("epoch-hole:3", "2026-07-23T00:00:02.000Z", "unsafe suffix"),
    );

    const replay = await store.readAfter(cwd, sessionId, "epoch-hole:1");
    expect(replay).toHaveLength(1);
    expect(JSON.parse(replay[0]!.data)).toMatchObject({
      type: "stream.gap",
      reason: "sequence_hole",
      expectedSeq: 2,
      observedSeq: 3,
    });
    expect(replay[0]?.data).not.toContain("unsafe suffix");
  });

  it("compacts by UTF-8 byte target and record count, not character count alone", async () => {
    const cwd = await workspace();
    const sessionId = "session-byte-bound";
    const store = new DurableEventStore(
      {
        maxEventFileBytes: 500,
        targetEventFileBytes: 220,
        maxEventRecords: 2,
        maxEventRecordBytes: 1_000,
      },
      database,
    );
    await store.append(
      cwd,
      sessionId,
      record("epoch-bound:1", "2026-07-23T00:00:01.000Z", "你好".repeat(30)),
    );
    await store.append(
      cwd,
      sessionId,
      record("epoch-bound:2", "2026-07-23T00:00:02.000Z", "第二条".repeat(30)),
    );
    await store.append(
      cwd,
      sessionId,
      record("epoch-bound:3", "2026-07-23T00:00:03.000Z", "第三条".repeat(30)),
    );
    const state = await database.get<{ retained_bytes: number }>(
      "SELECT retained_bytes FROM session_streams WHERE workspace_path = ? AND session_id = ?",
      [cwd, sessionId],
    );
    expect(state?.retained_bytes).toBeLessThanOrEqual(500);
    expect((await store.readAfter(cwd, sessionId)).length).toBeLessThanOrEqual(2);
  });

  it("persists a record larger than the SSE pending budget and preserves its cursor", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const first = record("large:1", "2026-07-23T00:00:00.000Z", "start");
    const large = record("large:2", "2026-07-23T00:00:01.000Z", "x".repeat(800 * 1024));
    const last = record("large:3", "2026-07-23T00:00:02.000Z", "done");
    for (const event of [first, large, last]) await store.append(cwd, "oversized", event);
    expect(await store.readAfter(cwd, "oversized", "large:1")).toEqual([large, last]);
  });

  it("rejects an individual serialized record above the hard record bound", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({ maxEventRecordBytes: 128 }, database);
    await expect(
      store.append(
        cwd,
        "session-oversized",
        record("epoch-size:1", "2026-07-23T00:00:00.000Z", "x".repeat(500)),
      ),
    ).rejects.toThrow(/serialized bytes/);
  });

  it("serves repeated cursor reads consistently and sees events appended after a cached read", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const sessionId = "session-cache";
    await store.append(cwd, sessionId, record("epoch-c:1", "2026-07-23T00:00:01.000Z", "one"));
    await store.append(cwd, sessionId, record("epoch-c:2", "2026-07-23T00:00:02.000Z", "two"));

    const first = await store.readAfter(cwd, sessionId, "epoch-c:1");
    expect(first.map((item) => item.id)).toEqual(["epoch-c:2"]);

    // A second read with the same cursor returns the same tail (may hit cache).
    const second = await store.readAfter(cwd, sessionId, "epoch-c:1");
    expect(second.map((item) => item.id)).toEqual(["epoch-c:2"]);

    // Appending a new event must invalidate the stale parse and be visible.
    await store.append(cwd, sessionId, record("epoch-c:3", "2026-07-23T00:00:03.000Z", "three"));
    const third = await store.readAfter(cwd, sessionId, "epoch-c:1");
    expect(third.map((item) => item.id)).toEqual(["epoch-c:2", "epoch-c:3"]);
  });

  it("does not expose mutable cached event objects to callers", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    await store.append(
      cwd,
      "session-mutation",
      record("epoch-m:1", "2026-07-23T00:00:00.000Z", "original"),
    );

    const first = await store.readAfter(cwd, "session-mutation");
    first[0]!.data = "mutated";
    const second = await store.readAfter(cwd, "session-mutation");

    expect(second[0]!.data).toContain("original");
  });

  it("allocates consecutive IDs through the writer under concurrent publication and deduplicates raw IDs", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const draft = record("ignored:0", "2026-07-23T00:00:00.000Z", "allocated");
    await Promise.all(
      Array.from({ length: 50 }, () => store.publishRecord(cwd, "session", "alpha", draft)),
    );
    const events = await store.readAfter(cwd, "session");
    expect(events.map((item) => item.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `alpha:${index + 1}`),
    );
    await store.append(cwd, "session", events[0]!);
    expect(await store.nextSequence(cwd, "session")).toBe(50);
    expect(await store.latestCursor(cwd, "session")).toBe("alpha:50");
    expect(await store.readAfter(cwd, "session", "alpha:49")).toEqual([events[49]]);
    expect(await store.readAfter(cwd, "other-session")).toEqual([]);
  });

  it("requires a signal for conditional journal writes", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const draft = record("alpha:1", "2026-07-23T00:00:00.000Z", "cancelled");
    await expect(
      store.appendConditional(cwd, "session", draft, (() => true) as unknown as AbortSignal),
    ).rejects.toThrow("requires an AbortSignal");
    expect(await store.readAfter(cwd, "session")).toEqual([]);
  });

  it("cancels a queued write without consuming a cursor when its guard is aborted", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const draft = record("ignored:0", "2026-07-23T00:00:00.000Z", "cancelled");
    const controller = new AbortController();
    let release!: () => void;
    let notify!: () => void;
    const pending = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = database.events.bind(database);
    const spy = vi
      .spyOn(database, "events")
      .mockImplementation(async (workspace, session, command) => {
        if (command.action === "publish" && command.guard) {
          notify();
          await gate;
        }
        return send(workspace, session, command);
      });
    const publishing = store.publishRecord(cwd, "session", "alpha", draft, controller.signal);
    await pending;
    controller.abort();
    release();
    expect(await publishing).toEqual({ outcome: "cancelled" });
    spy.mockRestore();
    expect(await store.readAfter(cwd, "session")).toEqual([]);
    await store.publishRecord(cwd, "session", "alpha", draft);
    expect(await store.latestCursor(cwd, "session")).toBe("alpha:1");
  });

  it("keeps a committed cursor replayable when its owner cancels before live delivery", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const hub = new ConversationEventHub(store, { createStreamEpoch: () => "epoch" });
    const controller = new AbortController();
    const live: string[] = [];
    await hub.subscribe(
      cwd,
      "session",
      undefined,
      (event) => {
        if (event.id) live.push(event.id);
      },
      false,
    );
    const send = database.events.bind(database);
    const spy = vi
      .spyOn(database, "events")
      .mockImplementation(async (workspace, session, command) => {
        const result = await send(workspace, session, command);
        if (command.action === "publish" && command.guard) controller.abort();
        return result;
      });
    try {
      await hub.publish(cwd, "session", { type: "operation.started" }, controller.signal);
      expect(live).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    await hub.publish(cwd, "session", { type: "operation.settled" });
    expect(live).toEqual(["epoch:2"]);
    expect((await store.readAfter(cwd, "session")).map((event) => event.id)).toEqual([
      "epoch:1",
      "epoch:2",
    ]);
  });

  it("counts a turn without files and only publishes previews for files present at settlement", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const hub = new ConversationEventHub(store);
    const lifecycle = new DurableTurnLifecycle(hub, database);
    const turns = new TurnArtifactRepository(database);
    const start = async (runId: string) => {
      await lifecycle.prepare(cwd, "session", runId);
      await lifecycle.observe(cwd, "session", { type: "operation.started", runId });
    };
    const settle = (runId: string) =>
      lifecycle.observe(cwd, "session", { type: "operation.settled", runId });
    await start("empty");
    const vanished = join(cwd, "vanished.txt");
    await writeFile(vanished, "temporary");
    await rm(vanished);
    expect(await settle("empty")).toBe(true);
    expect(await turns.forSession(cwd, "session")).toEqual([]);

    await start("with-file");
    await writeFile(join(cwd, "result.txt"), "result");
    expect(await settle("with-file")).toBe(true);
    expect(await settle("with-file")).toBe(false);
    expect(await turns.forSession(cwd, "session")).toMatchObject([
      { turn_id: "with-file", turn_ordinal: 2, artifacts: [{ path: "result.txt" }] },
    ]);
    expect((await store.readAfter(cwd, "session")).map((event) => event.event)).toEqual([
      "turn.artifacts",
    ]);
  });

  it("fences a delayed old epoch after the writer activates its replacement", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({}, database);
    const draft = record("ignored:0", "2026-07-23T00:00:00.000Z", "data");
    await store.publishRecord(cwd, "session", "old", draft);
    const send = database.events.bind(database);
    const spy = vi
      .spyOn(database, "events")
      .mockImplementation(async (workspace, session, command) => {
        if (command.action === "publish" && command.guard) {
          await send(workspace, session, {
            ...command,
            epoch: "new",
            guard: undefined,
            publishId: undefined,
          });
        }
        return send(workspace, session, command);
      });
    expect(
      await store.publishRecord(cwd, "session", "old", draft, new AbortController().signal),
    ).toEqual({
      outcome: "cancelled",
    });
    spy.mockRestore();
    expect(await store.latestCursor(cwd, "session")).toBe("new:1");
  });

  it("commits artifact summaries with their event and restores both on disk reopen", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "event-atomic-disk-"));
    cleanup.push(cwd);
    const path = join(cwd, "state.sqlite");
    const db = new SqliteStateStore({ path, separateReader: true });
    const turn = {
      turn_id: "turn",
      session_id: "session",
      assistant_message_id: "assistant",
      ended_at: "2026-07-23T00:00:00.000Z",
      artifacts: [{ path: "plot.png", kind: "image", mime: "image/png", size: 12 }],
    };
    const draft = record("ignored:0", turn.ended_at, "turn");
    try {
      await db.start();
      const tiny = new DurableEventStore({ maxEventRecordBytes: 1 }, db);
      const store = new DurableEventStore({}, db);
      const turns = new TurnArtifactRepository(db);
      await expect(
        tiny.publishRecord(cwd, "session", "epoch", draft, undefined, turn),
      ).rejects.toThrow("serialized bytes");
      expect(await turns.forSession(cwd, "session")).toEqual([]);
      expect(await store.latestCursor(cwd, "session")).toBeNull();
      await store.publishRecord(cwd, "session", "epoch", draft, undefined, turn);
      await db.crashForTest();
      await vi.waitFor(() => expect(db.diagnostics().status).toBe("failed"));
      await db.close();
      await db.start();
      expect(await turns.forSession(cwd, "session")).toEqual([{ ...turn, turn_ordinal: 1 }]);
      expect(JSON.parse((await store.readAfter(cwd, "session"))[0]!.data)).toMatchObject({
        seq: 1,
        turnOrdinal: 1,
      });
      expect(await store.publishRecord(cwd, "session", "epoch", draft, undefined, turn)).toEqual({
        outcome: "duplicate",
      });
      expect(await store.latestCursor(cwd, "session")).toBe("epoch:1");
    } finally {
      await db.close();
    }
  });
});
