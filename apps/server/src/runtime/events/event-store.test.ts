import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DurableEventStore, parseSseBlock, type SseEventRecord } from "./event-store.js";
import { configRoot } from "../../storage/persistence.js";

const cleanup: string[] = [];
const originalHome = process.env.PI_SCIENCE_HOME;

beforeEach(async () => {
  const home = join(
    tmpdir(),
    `pi-science-event-home-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  cleanup.push(home);
  await mkdir(home, { recursive: true });
  process.env.PI_SCIENCE_HOME = home;
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.PI_SCIENCE_HOME;
  else process.env.PI_SCIENCE_HOME = originalHome;
  await Promise.all(
    cleanup
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

async function workspace(): Promise<string> {
  const cwd = join(
    tmpdir(),
    `pi-science-event-workspace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  cleanup.push(cwd);
  await mkdir(join(cwd, ".pi-science", "events"), { recursive: true });
  return cwd;
}

function record(id: string, createdAt: string, text: string): SseEventRecord {
  return { event: "message.delta", id, data: JSON.stringify({ text }), created_at: createdAt };
}

function paths(cwd: string, sessionId: string): { primary: string; fallback: string } {
  const safeId = createHash("sha256").update(sessionId).digest("hex");
  const workspaceKey = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 24);
  return {
    primary: join(resolve(cwd), ".pi-science", "events", `${safeId}.jsonl`),
    fallback: join(configRoot(), "events", workspaceKey, `${safeId}.jsonl`),
  };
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
    const store = new DurableEventStore();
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

  it("merges primary and fallback logs in order and deduplicates identical event IDs", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
    const sessionId = "session-split";
    const target = paths(cwd, sessionId);
    await mkdir(
      join(
        configRoot(),
        "events",
        createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 24),
      ),
      { recursive: true },
    );

    const duplicate = record("epoch-x:2", "2026-07-23T00:00:02.000Z", "duplicate");
    await writeFile(
      target.primary,
      [
        JSON.stringify(record("epoch-x:1", "2026-07-23T00:00:01.000Z", "primary")),
        JSON.stringify(duplicate),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      target.fallback,
      [
        JSON.stringify(duplicate),
        JSON.stringify(record("epoch-x:3", "2026-07-23T00:00:03.000Z", "fallback")),
      ].join("\n") + "\n",
      "utf8",
    );

    const replay = await store.readAfter(cwd, sessionId);
    expect(replay.map((item) => item.id)).toEqual(["epoch-x:1", "epoch-x:2", "epoch-x:3"]);
  });

  it("orders sequence numbers within one epoch before wall-clock timestamps", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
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
    const store = new DurableEventStore();
    const createdAt = "2026-07-23T00:00:00.000Z";
    await store.append(cwd, "session-epoch-tie", record("z-old:1", createdAt, "old"));
    await store.append(cwd, "session-epoch-tie", record("a-new:1", createdAt, "new"));

    expect((await store.readAfter(cwd, "session-epoch-tie")).map((item) => item.id)).toEqual([
      "z-old:1",
      "a-new:1",
    ]);
  });

  it("continues to replay legacy numeric cursors", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
    await store.append(cwd, "session-legacy", record("1", "2026-07-23T00:00:01.000Z", "one"));
    await store.append(cwd, "session-legacy", record("2", "2026-07-23T00:00:02.000Z", "two"));

    expect((await store.readAfter(cwd, "session-legacy", "1")).map((item) => item.id)).toEqual([
      "2",
    ]);
  });

  it("emits a stream gap instead of blindly replaying deltas for a missing cursor", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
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
    const store = new DurableEventStore();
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
    const store = new DurableEventStore({
      maxEventFileBytes: 500,
      targetEventFileBytes: 220,
      maxEventRecords: 2,
      maxEventRecordBytes: 1_000,
    });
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
    const target = paths(cwd, sessionId);
    const bytes = Buffer.byteLength(await readFile(target.primary, "utf8"), "utf8");
    expect(bytes).toBeLessThanOrEqual(500);
    expect((await store.readAfter(cwd, sessionId)).length).toBeLessThanOrEqual(2);
  });

  it("persists a record larger than the SSE pending budget and preserves its cursor", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
    const first = record("large:1", "2026-07-23T00:00:00.000Z", "start");
    const large = record("large:2", "2026-07-23T00:00:01.000Z", "x".repeat(800 * 1024));
    const last = record("large:3", "2026-07-23T00:00:02.000Z", "done");
    for (const event of [first, large, last]) await store.append(cwd, "oversized", event);
    expect(await store.readAfter(cwd, "oversized", "large:1")).toEqual([large, last]);
  });

  it("rejects an individual serialized record above the hard record bound", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore({ maxEventRecordBytes: 128 });
    await expect(
      store.append(
        cwd,
        "session-oversized",
        record("epoch-size:1", "2026-07-23T00:00:00.000Z", "x".repeat(500)),
      ),
    ).rejects.toThrow(/serialized bytes/);
  });

  it("keeps guarded appends subject to the same journal compaction bound", async () => {
    const cwd = await workspace();
    let compactions = 0;
    const store = new DurableEventStore({
      maxEventFileBytes: 1,
      targetEventFileBytes: 1,
      onCompaction: () => {
        compactions += 1;
      },
    });

    expect(
      await store.appendConditional(
        cwd,
        "session-conditional-bound",
        record("epoch-bound:1", "2026-07-23T00:00:00.000Z", "guarded"),
        () => true,
      ),
    ).toBe(true);
    expect(compactions).toBe(1);
    const target = paths(cwd, "session-conditional-bound").primary;
    expect((await readFile(target, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("does not fallback-write an already appended event when compaction fails", async () => {
    const cwd = await workspace();
    const sessionId = "session-compaction";
    const target = paths(cwd, sessionId);
    const store = new DurableEventStore({
      maxEventFileBytes: 1,
      compact: async () => {
        throw new Error("forced compaction failure");
      },
    });
    await store.append(
      cwd,
      sessionId,
      record("epoch-compact:1", "2026-07-23T00:00:00.000Z", "kept once"),
    );
    const primary = (await readFile(target.primary, "utf8")).trim().split("\n");
    expect(primary).toHaveLength(1);
    await expect(readFile(target.fallback, "utf8")).rejects.toThrow();
  });

  it("rolls back a conditional append invalidated during the filesystem write", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
    let checks = 0;
    const appended = await store.appendConditional(
      cwd,
      "session-conditional",
      record("1", "2026-07-23T00:00:01.000Z", "cancelled"),
      () => ++checks < 3,
    );

    expect(appended).toBe(false);
    expect(await store.readAfter(cwd, "session-conditional")).toEqual([]);

    await store.append(cwd, "session-conditional", record("1", "2026-07-23T00:00:02.000Z", "next"));
    expect((await store.readAfter(cwd, "session-conditional")).map((item) => item.data)).toEqual([
      JSON.stringify({ text: "next" }),
    ]);
  });

  it("serves repeated cursor reads consistently and sees events appended after a cached read", async () => {
    const cwd = await workspace();
    const store = new DurableEventStore();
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
    const store = new DurableEventStore();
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
});

it("decodes old persisted lifecycle only on read, preserving cursor and source bytes", async () => {
  const cwd = await workspace();
  const sessionId = "historical-wire";
  const path = paths(cwd, sessionId).primary;
  const raw: SseEventRecord[] = [
    {
      event: "agent_start",
      id: "old:1",
      created_at: "2026-01-01T00:00:00Z",
      data: JSON.stringify({
        type: "agent_start",
        schemaVersion: 2,
        seq: 1,
        runId: "r",
        turnId: "r",
      }),
    },
    {
      event: "session.idle",
      id: "old:2",
      created_at: "2026-01-01T00:00:01Z",
      data: JSON.stringify({
        type: "session.idle",
        schemaVersion: 2,
        seq: 2,
        runId: "r",
        turnId: "r",
        payload: { type: "session.idle", outcome: "ok" },
      }),
    },
  ];
  const bytes = raw.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await writeFile(path, bytes);
  const replay = await new DurableEventStore().readAfter(cwd, sessionId);
  expect(replay.map((record) => record.event)).toEqual(["operation.started", "operation.settled"]);
  expect(replay.map((record) => record.id)).toEqual(["old:1", "old:2"]);
  expect(replay.map((record) => record.created_at)).toEqual(raw.map((record) => record.created_at));
  expect(JSON.parse(replay[1]!.data)).toMatchObject({
    schemaVersion: 3,
    seq: 2,
    status: "completed",
    payload: { type: "operation.settled", status: "completed" },
  });
  expect(await readFile(path, "utf8")).toBe(bytes);
});
