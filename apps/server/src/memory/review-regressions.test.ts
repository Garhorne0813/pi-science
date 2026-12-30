import { AgentSessionRepository } from "../runtime/agent/agent-session-repository.js";
import { ExecutionRepository } from "../runtime/executions/execution-repository.js";
import {
  fullTextSnapshotPath,
  fullTextVersionPath,
} from "../runtime/citations/citation-fulltext.js";
import { snapshotIdOf } from "../runtime/citations/citation-source.js";
import { writeJsonAtomic } from "../storage/persistence.js";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStateStore } from "../storage/sqlite/state-store.js";
import { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { MemoryService } from "./service.js";
import type { MemoryContext } from "./schema.js";
let root: string, store: SqliteStateStore, memory: MemoryService, ctx: MemoryContext;
const content = (body = "User prefers concise replies", title = "Reply style") => ({
  scope: "project" as const,
  kind: "preference" as const,
  title,
  body,
  evidenceLevel: "user_stated" as const,
  sources: [],
});
const call = (action: string, input: Record<string, unknown> = {}, context = ctx) =>
  store.memory<any>({
    context,
    action,
    input,
  } as import("../modules/memory/commands.js").MemoryCommand);
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memory-review-"));
  await mkdir(join(root, ".pi-science"));
  store = new SqliteStateStore({ path: join(root, "state.sqlite") });
  memory = new MemoryService(
    store,
    new WorkspaceRepository(store),
    new AgentSessionRepository(),
    new ExecutionRepository(),
  );
  ctx = (await memory.context(root)).context;
});
afterEach(async () => {
  await store.close();
  await rm(root, { recursive: true, force: true });
});
it("preserves terminal run states and makes cancellation idempotent", async () => {
  for (const status of ["completed", "failed", "interrupted"]) {
    const r = await call("run.enqueue", {
      kind: "dream",
      logicalKey: status,
      deadline: Date.now() + 60000,
    });
    await store.run(
      "UPDATE memory_background_runs SET status=?,data=json_set(data,'$.status',?,'$.endedAt',123,'$.tokens',42) WHERE id=?",
      [status, status, r.id],
    );
    await expect(call("run.cancel", { id: r.id })).rejects.toMatchObject({
      kind: "conflict",
    });
    expect(await call("run.get", { id: r.id })).toMatchObject({
      status,
      endedAt: 123,
      tokens: 42,
    });
  }
  const r = await call("run.enqueue", {
    kind: "dream",
    logicalKey: "cancel",
    deadline: Date.now() + 60000,
  });
  const cancelled = await call("run.cancel", { id: r.id });
  expect(await call("run.cancel", { id: r.id })).toEqual(cancelled);
});
it("bounds Agent search previews while keeping full read and human pagination", async () => {
  for (let n = 0; n < 30; n++)
    await call("write", { content: content(`User prefers concise replies (${n})`) });
  const agent = { ...ctx, actor: "agent" as const };
  const result = await call("agent.search", { q: "reply" }, agent);
  expect(result.records.length).toBeGreaterThan(0);
  expect(result.records.length).toBeLessThanOrEqual(20);
  expect(JSON.stringify(result).length).toBeLessThan(6100);
  expect(result.truncated).toBe(true);
  expect(result.records[0].body).toBeUndefined();
  expect(result.records[0].sources).toBeUndefined();
  expect((await call("read", { id: result.records[0].id }, agent)).record.body).toContain(
    "User prefers concise replies",
  );
  expect((await call("browse")).total).toBe(30);
});
it("includes matching unpinned Profile and Project records", async () => {
  const task = (await call("write", { content: content() })).record;
  const profile = (
    await call("write", {
      content: {
        ...content(),
        scope: "profile",
        title: "Reply style",
        body: "Use concise replies",
      },
    })
  ).record;
  const profileOnly = await call("recall", {
    q: "reply style use concise replies",
    scope: "profile",
  });
  expect(profileOnly.records.map((record: { id: string }) => record.id)).toEqual([profile.id]);
  const result = await call("recall", { q: "reply style use concise replies" });
  expect(result.records.map((record: { id: string }) => record.id)).toEqual([profile.id, task.id]);
});

it("skips unavailable message evidence for this recall and recovers on the next", async () => {
  const findPath = vi.spyOn(memory.sessions, "findPath").mockResolvedValue("transcript");
  const messages = vi
    .spyOn(memory.sessions, "messages")
    .mockResolvedValue([{ id: "message", role: "user", content: [] }]);
  const validated = await memory.validateContent(root, ctx, {
    ...content(),
    sources: [{ kind: "message", locator: "session@message" }],
  });
  const record = (await call("write", { content: validated })).record;
  expect(record.status).toBe("active");

  findPath.mockRejectedValueOnce(Object.assign(new Error("transient I/O error"), { code: "EIO" }));
  expect((await memory.recall(root, ctx, { q: "concise" })).records).toEqual([]);
  // Transcript readers can also return an empty result when their read fails.
  messages.mockResolvedValueOnce([]);
  expect((await memory.recall(root, ctx, { q: "concise" })).records).toEqual([]);
  expect((await call("read", { id: record.id })).record).toMatchObject({
    status: "active",
    revision: record.revision,
    contentHash: record.contentHash,
  });
  expect((await memory.recall(root, ctx, { q: "concise" })).records.map((row) => row.id)).toEqual([
    record.id,
  ]);
});

it("distinguishes a partially written Artifact catalog from a confirmed evidence change", async () => {
  const path = join(root, ".pi-science", "artifacts.jsonl");
  const artifact = { artifact_id: "artifact", version: 1, sha256: "a".repeat(64) };
  await writeFile(path, JSON.stringify(artifact));
  const validated = await memory.validateContent(root, ctx, {
    ...content(),
    sources: [{ kind: "artifact", locator: artifact.artifact_id, version: "1" }],
  });
  const record = (await call("write", { content: validated })).record;
  expect(record.status).toBe("active");

  await writeFile(path, '{"artifact_id":');
  expect((await memory.recall(root, ctx, { q: "concise" })).records).toEqual([]);
  expect((await call("read", { id: record.id })).record.status).toBe("active");

  await writeFile(path, JSON.stringify(artifact));
  expect((await memory.recall(root, ctx, { q: "concise" })).records.map((row) => row.id)).toEqual([
    record.id,
  ]);
  await writeFile(path, JSON.stringify({ ...artifact, sha256: "b".repeat(64) }));
  expect((await memory.recall(root, ctx, { q: "concise" })).records).toEqual([]);
  expect((await call("read", { id: record.id })).record).toMatchObject({
    status: "needs_review",
    reviewStatus: "stale",
  });
});

it("skips an unreadable citation snapshot for this recall and recovers on the next", async () => {
  const snapshot = {
    kind: "doi" as const,
    id: "10.1234/concise",
    requested_version: null,
    state: "available",
    content_sha256: "a".repeat(64),
    passages: [{ text: "Use concise replies." }],
  };
  const version = snapshotIdOf(snapshot)!;
  const path = fullTextVersionPath(root, snapshot.kind, snapshot.id, version);
  await writeJsonAtomic(fullTextSnapshotPath(root, snapshot.kind, snapshot.id), snapshot);
  await writeJsonAtomic(path, snapshot);
  const validated = await memory.validateContent(root, ctx, {
    ...content(),
    sources: [{ kind: "citation", locator: `doi:${snapshot.id}` }],
  });
  const record = (await call("write", { content: validated })).record;
  expect(record.status).toBe("active");
  expect(validated.sources[0]).toMatchObject({ version, digest: snapshot.content_sha256 });

  await writeFile(path, "{");
  await writeFile(fullTextSnapshotPath(root, snapshot.kind, snapshot.id), "{");
  expect((await memory.recall(root, ctx, { q: "concise" })).records).toEqual([]);
  expect((await call("read", { id: record.id })).record).toMatchObject({
    status: "active",
    revision: record.revision,
  });

  await writeJsonAtomic(path, snapshot);
  expect((await memory.recall(root, ctx, { q: "concise" })).records.map((row) => row.id)).toEqual([
    record.id,
  ]);
});

it("pins accepted memory sources and invalidates transitive dependents on change", async () => {
  const original = (
    await call("write", {
      content: content("Use English replies", "Reply language"),
    })
  ).record;
  const raw = {
    ...content(),
    sources: [{ kind: "memory", locator: original.id }],
  };
  const pinned = await memory.validateContent(root, ctx, raw);
  expect(pinned.sources[0]).toMatchObject({
    version: String(original.revision),
    digest: original.contentHash,
  });
  const dependent = (await call("write", { content: pinned })).record;
  const chainContent = await memory.validateContent(root, ctx, {
    ...content("User prefers dark theme", "UI theme"),
    sources: [{ kind: "memory", locator: dependent.id }],
  });
  const chain = (await call("write", { content: chainContent })).record;
  const replace = {
    id: original.id,
    operation: "replace",
    expectedRevision: original.revision,
    contentHash: original.contentHash,
  };
  const unchanged = {
    ...replace,
    operationKey: "unchanged-original-content",
    content: content("Use English replies", "Reply language"),
  };
  await expect(call("write", unchanged)).resolves.toEqual({ record: original });
  await expect(call("write", unchanged)).resolves.toEqual({ record: original });
  expect((await call("history", { id: original.id })).revisions).toHaveLength(1);
  await expect(
    memory.validateContent(root, ctx, pinned, { requirePinnedMemory: true }),
  ).resolves.toEqual(pinned);

  await call("write", {
    ...replace,
    content: content("Use Chinese replies", "Reply language"),
  });
  await expect(
    call("write", { ...unchanged, operationKey: "stale-original-content" }),
  ).rejects.toMatchObject({ kind: "conflict" });
  for (const id of [dependent.id, chain.id])
    expect((await call("read", { id })).record).toMatchObject({
      status: "needs_review",
      reviewStatus: "stale",
    });
  await expect(
    memory.validateContent(root, ctx, pinned, { requirePinnedMemory: true }),
  ).rejects.toMatchObject({ kind: "conflict" });
  await expect(
    call("approve", {
      id: dependent.id,
      expectedRevision: dependent.revision,
      contentHash: dependent.contentHash,
    }),
  ).rejects.toMatchObject({ kind: "conflict" });
});
it("rejects pending, archived and unpinned stored memory evidence", async () => {
  const original = (await call("write", { content: content() })).record;
  const raw = {
    ...content(),
    sources: [{ kind: "memory", locator: original.id }],
  };
  await expect(
    memory.validateContent(root, ctx, raw, { requirePinnedMemory: true }),
  ).rejects.toMatchObject({ kind: "conflict" });
  await call("write", {
    id: original.id,
    operation: "archive",
    expectedRevision: original.revision,
    contentHash: original.contentHash,
  });
  await expect(memory.validateContent(root, ctx, raw)).rejects.toMatchObject({
    kind: "conflict",
  });
  const pending = (
    await call("write", {
      content: content("Use 37°C as the default format for cell culture."),
    })
  ).record;
  await expect(
    memory.validateContent(root, ctx, {
      ...raw,
      sources: [{ kind: "memory", locator: pending.id }],
    }),
  ).rejects.toMatchObject({ kind: "conflict" });
});

it("reconciles unsafe legacy auto-accepted records into review before recall", async () => {
  const r = (
    await call("write", {
      content: content("Use 37°C as the default format for cell culture."),
    })
  ).record;
  await store.run(
    "UPDATE memory_records SET status='active',data=json_set(data,'$.status','active','$.reviewRequired',json('false'),'$.reviewStatus','not_required') WHERE id=?",
    [r.id],
  );
  expect((await call("recall", { q: "culture" })).records).toEqual([]);
  expect((await call("read", { id: r.id })).record).toMatchObject({
    status: "needs_review",
    reviewStatus: "stale",
    reviewRequired: true,
  });
});
it("rejects new memory cycles and invalidates dependents after upstream deletion", async () => {
  const a = (await call("write", { content: content() })).record;
  const pinned = await memory.validateContent(root, ctx, {
    ...content("Use Markdown for document headings"),
    sources: [{ kind: "memory", locator: a.id }],
  });
  const b = (await call("write", { content: pinned })).record;
  const cycle = await memory.validateContent(root, ctx, {
    ...content(),
    sources: [{ kind: "memory", locator: b.id }],
  });
  await expect(
    call("write", {
      operation: "replace",
      id: a.id,
      expectedRevision: a.revision,
      contentHash: a.contentHash,
      content: cycle,
    }),
  ).rejects.toMatchObject({ kind: "invalid_input" });
  await call("delete", {
    id: a.id,
    expectedRevision: a.revision,
    contentHash: a.contentHash,
  });
  expect((await call("read", { id: b.id })).record.status).toBe("needs_review");
});
async function budgetRun(key: string) {
  const r = await call("run.enqueue", {
    kind: "dream",
    logicalKey: key,
    deadline: Date.now() + 60000,
    maxCostUsd: 0.1,
  });
  return call("run.claim", { id: r.id });
}
async function journal(leaseToken: string) {
  return store.get<any>("SELECT * FROM memory_run_usage WHERE lease_token=?", [leaseToken]);
}
it.each(["cancel", "fail", "interrupted"] as const)(
  "releases an unused claim after %s without consuming the daily budget",
  async (terminal) => {
    const r = await budgetRun(terminal);
    if (terminal === "cancel") await call("run.cancel", { id: r.id });
    else if (terminal === "fail")
      await call("run.fail", {
        id: r.id,
        leaseToken: r.leaseToken,
        error: "before provider dispatch",
      });
    else {
      await store.run(
        "UPDATE memory_background_runs SET status='interrupted',data=json_set(data,'$.status','interrupted') WHERE id=?",
        [r.id],
      );
      await call("run.reconcile");
    }
    expect(await journal(r.leaseToken)).toMatchObject({
      state: "released",
      reserved_tokens: 0,
      reserved_cost_usd: 0,
      tokens: 0,
      cost_usd: 0,
    });
    expect(await budgetRun(terminal + "-next")).not.toBeNull();
  },
);
it.each([false, true])("recovers a crash across restart; dispatched=%s", async (dispatched) => {
  const r = await budgetRun("crash");
  if (dispatched) await call("run.dispatch", { id: r.id, leaseToken: r.leaseToken });
  await store.close();
  store = new SqliteStateStore({ path: join(root, "state.sqlite") });
  memory = new MemoryService(
    store,
    new WorkspaceRepository(store),
    new AgentSessionRepository(),
    new ExecutionRepository(),
  );
  await store.start();
  await store.run(
    "UPDATE memory_background_runs SET lease_until=0,data=json_set(data,'$.leaseUntil',0) WHERE id=?",
    [r.id],
  );
  await call("run.reconcile");
  expect(await journal(r.leaseToken)).toMatchObject({
    state: dispatched ? "estimated" : "released",
    reserved_tokens: 0,
    reserved_cost_usd: 0,
    tokens: dispatched ? 6000 : 0,
    cost_usd: dispatched ? 0.1 : 0,
  });
  const reclaimed = await call("run.claim", { id: r.id });
  expect(reclaimed.leaseToken).not.toBe(r.leaseToken);
  await expect(call("run.dispatch", { id: r.id, leaseToken: r.leaseToken })).rejects.toMatchObject({
    kind: "conflict",
  });
});
it("settles late measured usage after cancellation without reviving the run", async () => {
  const r = await budgetRun("late");
  await call("run.dispatch", { id: r.id, leaseToken: r.leaseToken });
  const cancelled = await call("run.cancel", { id: r.id });
  expect(await call("run.cancel", { id: r.id })).toEqual(cancelled);
  const next = await call("run.enqueue", {
    kind: "dream",
    logicalKey: "after-late-usage",
    deadline: Date.now() + 60000,
    maxCostUsd: 0.1,
  });
  expect(await call("run.claim", { id: next.id })).not.toBeNull();
  expect(await journal(r.leaseToken)).toMatchObject({
    state: "estimated",
    tokens: 6000,
    reserved_tokens: 0,
  });
  await call("run.usage", {
    id: r.id,
    leaseToken: r.leaseToken,
    tokens: 10,
    costUsd: 0.001,
  });
  expect(await journal(r.leaseToken)).toMatchObject({
    state: "settled",
    tokens: 10,
    cost_usd: 0.001,
    reserved_tokens: 0,
  });
  const run = await call("run.get", { id: r.id });
  expect(run).toMatchObject({
    status: "cancelled",
    usage: { estimatedTokens: 0, measuredTokens: 10 },
  });
  await expect(
    call("run.finish", {
      id: r.id,
      leaseToken: r.leaseToken,
      outputs: [],
      tokens: 10,
      costUsd: 0.001,
    }),
  ).rejects.toMatchObject({ kind: "conflict" });
  await call("run.usage", {
    id: r.id,
    leaseToken: r.leaseToken,
    tokens: 10,
    costUsd: 0.001,
  });
  await expect(
    call("run.usage", {
      id: r.id,
      leaseToken: r.leaseToken,
      tokens: -1,
      costUsd: 0,
    }),
  ).rejects.toMatchObject({ kind: "conflict" });
});
it("settles a superseded attempt without touching the replacement lease", async () => {
  const a = await budgetRun("superseded");
  await call("run.dispatch", { id: a.id, leaseToken: a.leaseToken });
  await store.run(
    "UPDATE memory_background_runs SET lease_until=0,data=json_set(data,'$.leaseUntil',0) WHERE id=?",
    [a.id],
  );
  const b = await call("run.claim", { id: a.id });
  await call("run.usage", {
    id: a.id,
    leaseToken: a.leaseToken,
    tokens: 25,
    costUsd: 0.002,
  });
  expect(await journal(a.leaseToken)).toMatchObject({
    state: "settled",
    tokens: 25,
  });
  expect(await journal(b.leaseToken)).toMatchObject({
    state: "reserved",
    reserved_tokens: 6000,
  });
  expect(await call("run.get", { id: a.id })).toMatchObject({
    status: "running",
    leaseToken: b.leaseToken,
    reservedTokens: 6000,
  });
});

it("reuses same-turn ranking and validates current evidence and edits", async () => {
  const path = join(root, "figure.txt");
  await writeFile(path, "one");
  const raw = {
    ...content("Use concise replies"),
    pinned: true,
    sources: [{ kind: "file", locator: "figure.txt" }],
  };
  const validated = await memory.validateContent(root, ctx, raw);
  const { record } = await memory.command(ctx, "write", { content: validated });
  const execute = vi.spyOn(store, "memory");
  const agent = { ...ctx, actor: "agent" as const, sessionId: "session" };
  const input = { q: "anything", turnKey: "turn" };
  const first = await memory.recall(root, agent, input);
  expect(first.records).toEqual([
    {
      id: record!.id,
      scope: "project",
      body: raw.body,
      evidenceLevel: "user_stated",
      reviewStatus: "not_required",
    },
  ]);
  expect(await memory.recall(root, agent, input)).toEqual(first);
  expect(
    execute.mock.calls.filter(([command]) => (command as { action: string }).action === "recall"),
  ).toHaveLength(1);
  await writeFile(path, "two");
  expect((await memory.recall(root, agent, input)).records).toEqual([]);
  const { record: stale } = await memory.command(ctx, "read", { id: record!.id });
  expect(stale.status).toBe("needs_review");
  await memory.command(ctx, "delete", {
    id: stale.id,
    expectedRevision: stale.revision,
    contentHash: stale.contentHash,
  });
  expect((await memory.recall(root, agent, input)).records).toEqual([]);
  expect(
    execute.mock.calls.filter(([command]) => (command as { action: string }).action === "recall"),
  ).toHaveLength(2);
});
