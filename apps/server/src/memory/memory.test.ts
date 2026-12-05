import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStateStore } from "../storage/sqlite/state-store.js";
import { MemoryService } from "./service.js";
import { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { type MemoryContext, type MemoryRecord, type MemorySettings } from "./schema.js";
const user: MemoryContext = {
  ownerId: "alice",
  projectId: "project-a",
  actor: "user",
  sessionId: "session-a",
};
const agent = { ...user, actor: "agent" as const };
let stores: SqliteStateStore[] = [];
let root: string;
let store: SqliteStateStore;
const call = (action: string, input: Record<string, unknown> = {}, context = user) =>
  store.memory<any>({ action, input, context });
const content = (body = "用户偏好中文回答", kind = "preference", scope = "project") => ({
  scope,
  kind,
  title: "Language preference",
  body,
  evidenceLevel: "user_stated",
  sources:
    kind === "finding"
      ? [{ kind: "file", locator: "result.csv" }]
      : [{ kind: "message", locator: "session-a@message-a" }],
});
async function settings(update: (s: MemorySettings) => void) {
  const prev = await call("settings");
  const { revision, ...s } = prev;
  update(s);
  return call("settings.update", { expectedRevision: revision, settings: s });
}
async function write(body?: string, kind?: string, ctx: MemoryContext = agent) {
  return (await call("write", { content: content(body, kind) }, ctx)).record as MemoryRecord;
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memory-test-"));
  store = new SqliteStateStore({ path: join(root, "state.sqlite") });
  stores.push(store);
  await store.start();
  await settings((s) => {
    s.enabled = true;
  });
});
afterEach(async () => {
  await Promise.all(stores.map((s) => s.close()));
  stores = [];
  await rm(root, { recursive: true, force: true });
});
describe("unified worker transactions", () => {
  it("restores a consistent snapshot containing records, revisions and review policy", async () => {
    const r = await write();
    await settings((s) => {
      s.proactive = false;
    });
    const path = join(root, "backup.sqlite");
    await store.backup(path);
    const restored = new SqliteStateStore({ path });
    stores.push(restored);
    await restored.start();
    expect(
      await restored.memory({
        action: "read",
        context: user,
        input: { id: r.id },
      }),
    ).toMatchObject({ record: { body: r.body, contentHash: r.contentHash } });
    expect(await restored.memory({ action: "settings", context: user, input: {} })).toMatchObject({
      proactive: false,
    });
  });
  it("defaults to enabled and proactive without bypassing scientific review", async () => {
    const fresh = new SqliteStateStore({ path: ":memory:" });
    stores.push(fresh);
    await fresh.start();
    const s = await fresh.memory<any>({
      action: "settings",
      input: {},
      context: user,
    });
    expect(s).toMatchObject({
      enabled: true,
      proactive: true,
    });
    expect(await write()).toMatchObject({
      status: "active",
      reviewStatus: "not_required",
    });
    const disguised = (
      await call(
        "write",
        {
          content: {
            ...content("用户认为模型显著优于基线"),
            sources: [{ kind: "file", locator: "study.csv" }],
          },
        },
        agent,
      )
    ).record;
    expect(disguised.status).toBe("pending_review");
    expect((await call("recall", { q: "模型" })).records).toEqual([]);
    await expect(
      call(
        "approve",
        {
          id: disguised.id,
          expectedRevision: disguised.revision,
          contentHash: disguised.contentHash,
        },
        agent,
      ),
    ).rejects.toMatchObject({ kind: "forbidden" });
  });
  it("binds approval to content hash and revision, preserving old scientific versions until CAS approval", async () => {
    const r = await write("Observed model performance depends on the dataset", "finding");
    await expect(
      call("approve", {
        id: r.id,
        expectedRevision: r.revision,
        contentHash: "bad",
      }),
    ).rejects.toMatchObject({ kind: "conflict" });
    const approved = (
      await call("approve", {
        id: r.id,
        expectedRevision: r.revision,
        contentHash: r.contentHash,
      })
    ).record;
    const proposal = (
      await call(
        "write",
        {
          id: r.id,
          operation: "replace",
          expectedRevision: approved.revision,
          contentHash: approved.contentHash,
          content: content("Dataset result has a counterexample", "finding"),
        },
        agent,
      )
    ).proposal;
    expect((await call("read", { id: r.id })).record.body).toBe(r.body);
    await call("approve", {
      proposalId: proposal.id,
      expectedRevision: proposal.expectedRevision,
      contentHash: proposal.contentHash,
    });
    expect((await call("read", { id: r.id })).record).toMatchObject({
      body: proposal.candidate.body,
      status: "active",
      approvedContentHash: proposal.contentHash,
    });
    await expect(
      call("approve", {
        proposalId: proposal.id,
        expectedRevision: proposal.expectedRevision,
        contentHash: proposal.contentHash,
      }),
    ).rejects.toMatchObject({ kind: "conflict" });
    expect((await call("history", { id: r.id })).revisions).toHaveLength(2);
  });

  it("keeps unchanged approved content and reviews the same claim with changed evidence", async () => {
    const claim = content("Observed model performance depends on the dataset", "finding");
    const { record } = await call("write", { content: claim }, agent);
    const version = {
      id: record.id,
      expectedRevision: record.revision,
      contentHash: record.contentHash,
    };
    const { record: approved } = await call("approve", version);
    const replace = { ...version, operation: "replace" };

    await expect(call("write", { ...replace, content: claim }, agent)).resolves.toEqual({
      record: approved,
    });
    const newEvidence = { ...claim, sources: [{ kind: "file", locator: "retest.csv" }] };
    await expect(call("write", { ...replace, content: newEvidence }, agent)).resolves.toMatchObject(
      {
        record: approved,
        proposal: {
          status: "pending",
          candidate: { revision: record.revision + 1, sources: newEvidence.sources },
        },
      },
    );
    expect((await call("history", { id: record.id })).revisions).toHaveLength(1);
  });

  it("rejecting proposed edits preserves current record; concurrent proposals cannot overwrite the winner", async () => {
    const r = await write("Observed dataset outcome", "finding");
    await call("approve", { id: r.id, expectedRevision: r.revision, contentHash: r.contentHash });
    const input = {
      operation: "replace",
      id: r.id,
      expectedRevision: r.revision,
      contentHash: r.contentHash,
      content: content("Observed a different dataset outcome", "finding"),
    };
    const p = (await call("write", input, agent)).proposal;
    await call("reject", {
      proposalId: p.id,
      expectedRevision: p.expectedRevision,
      contentHash: p.contentHash,
    });
    expect((await call("read", { id: r.id })).record.contentHash).toBe(r.contentHash);
    const a = (await call("write", input, agent)).proposal;
    const b = (await call("write", input, agent)).proposal;
    await call("approve", {
      proposalId: a.id,
      expectedRevision: a.expectedRevision,
      contentHash: a.contentHash,
    });
    await expect(
      call("approve", {
        proposalId: b.id,
        expectedRevision: b.expectedRevision,
        contentHash: b.contentHash,
      }),
    ).rejects.toMatchObject({ kind: "conflict" });
  });
  it("serializes competing writers across separate SQLite workers and survives restart", async () => {
    const r = await write();
    const second = new SqliteStateStore({ path: join(root, "state.sqlite") });
    stores.push(second);
    await second.start();
    const input = {
      operation: "replace",
      id: r.id,
      expectedRevision: r.revision,
      contentHash: r.contentHash,
      content: content("用户偏好英语"),
    };
    const result = await Promise.allSettled([
      call("write", input, user),
      second.memory({ action: "write", input, context: user }),
    ]);
    expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    await store.close();
    store = new SqliteStateStore({ path: join(root, "state.sqlite") });
    stores.push(store);
    await store.start();
    expect((await call("read", { id: r.id })).record.revision).toBe(2);
  });
  it("operation idempotency retains results and refuses reuse for another request", async () => {
    const input = { content: content(), operationKey: "once" };
    const a = await call("write", input, agent);
    expect(await call("write", input, agent)).toEqual(a);
    await expect(
      call("write", { ...input, content: content("用户偏好英文") }, agent),
    ).rejects.toMatchObject({ kind: "conflict" });
    expect((await call("list")).records).toHaveLength(1);
  });
});

it("clears derived run snapshots on hard deletion and preserves idempotent deletion tombstones", async () => {
  const input = { content: content(), operationKey: "cached-write" };
  const record = (await call("write", input, agent)).record;
  const run = await call("run.enqueue", {
    kind: "dream",
    logicalKey: "snapshot",
    records: [record],
    recordIds: [record.id],
    deadline: Date.now() + 60000,
  });
  await call("delete", {
    id: record.id,
    expectedRevision: record.revision,
    contentHash: record.contentHash,
  });
  const snapshot = await call("run.get", { id: run.id });
  expect(snapshot.records).toEqual([]);
  expect(snapshot.status).toBe("cancelled");
  expect(await call("write", input, agent)).toEqual({ deleted: true });
  expect((await call("list")).records).toEqual([]);
});

it("browses all authorized matches beyond legacy caps before sorting and paging", async () => {
  const inserted: MemoryRecord[] = [];
  for (let n = 0; n < 230; n++) {
    const c = {
      ...content(
        `User prefers concise reply formatting for report ${n}`,
        n % 3 === 0 ? "workflow" : "preference",
      ),
      title: "Reply style",
    };
    let r = (await call("write", { content: c })).record as MemoryRecord;
    if (n % 10 === 0)
      r = (
        await call("write", {
          id: r.id,
          operation: "archive",
          expectedRevision: r.revision,
          contentHash: r.contentHash,
        })
      ).record;
    await store.run(
      "UPDATE memory_records SET data=json_set(data,'$.createdAt',?,'$.updatedAt',?) WHERE id=?",
      [1000 + n, 2000 - n, r.id],
    );
    inserted.push({ ...r, createdAt: 1000 + n, updatedAt: 2000 - n });
  }
  await call(
    "write",
    { content: { ...content(), title: "Reply style" } },
    { ...user, projectId: "other-project" },
  );
  const available = inserted.filter((record) => record.status === "active");
  const first = await call("browse", {});
  expect(first).toMatchObject({
    total: 207,
    page: 1,
    pageSize: 20,
    totalPages: 11,
    sort: "updated_desc",
  });
  expect(first.records.map((r: MemoryRecord) => r.id)).toEqual(
    available.slice(0, 20).map((r) => r.id),
  );
  const pages = await Promise.all(
    Array.from({ length: 11 }, (_, n) =>
      call("browse", { q: "reply", page: n + 1, sort: "created_desc" }),
    ),
  );
  expect(pages.every((p) => p.total === 207)).toBe(true);
  const ids = pages.flatMap((p) => p.records.map((r: MemoryRecord) => r.id));
  expect(ids).toEqual([...available].reverse().map((r) => r.id));
  expect(new Set(ids).size).toBe(207);
  expect(await call("browse", { page: 999 })).toMatchObject({
    page: 11,
    totalPages: 11,
  });
  const filters = {
    q: "reply",
    scope: "project",
    kind: "preference",
    status: "active",
    sort: "created_desc",
    pageSize: 100,
  };
  const expected = inserted
    .filter((r) => r.kind === "preference" && r.status === "active")
    .reverse();
  const filtered = await call("browse", filters);
  expect(filtered.total).toBe(expected.length);
  expect(filtered.records.map((r: MemoryRecord) => r.id)).toEqual(
    expected.slice(0, 100).map((r) => r.id),
  );
  expect(await call("browse", { q: "NoSuchMemory" })).toMatchObject({
    records: [],
    total: 0,
    page: 1,
    totalPages: 1,
  });
  const defaultSearch = await call("browse", { q: "reply" });
  expect(defaultSearch.sort).toBe("relevance");
  for (const invalid of [
    { page: 0 },
    { page: -1 },
    { page: 1.5 },
    { pageSize: 101 },
    { sort: "injected" },
    { status: "unknown" },
  ])
    await expect(call("browse", invalid)).rejects.toBeDefined();
  // This integration case performs hundreds of durable SQLite transactions;
  // native Windows runners need more than Vitest's five-second unit-test default.
}, 30_000);

it("uses the same subject for normalized deduplication without losing units or identifier case", async () => {
  const evidence = [{ kind: "file", locator: "study-a.csv" }];
  const finding = { ...content("Measured 12 μM for GeneA", "finding"), sources: evidence };
  const first = (await call("write", { content: finding }, agent)).record;
  const equivalent = (
    await call(
      "write",
      {
        content: {
          ...finding,
          body: "  " + finding.body,
          sources: [{ kind: "run", locator: "later-run" }],
        },
      },
      agent,
    )
  ).record;
  expect(equivalent.id).toBe(first.id);
  for (const body of [
    "Measured 12 μM for geneA",
    "Measured 1.2 μM for GeneA",
    "Measured 12 μM for GeneA at 30 °C",
  ])
    expect((await call("write", { content: { ...finding, body } }, agent)).record.id).not.toBe(
      first.id,
    );
  const other = { ...agent, projectId: "project-b" };
  expect((await call("write", { content: finding }, other)).record.id).not.toBe(first.id);
  await expect(
    call(
      "write",
      {
        content: {
          ...finding,
          body: "Another result",
          sources: [{ kind: "message", locator: "session-a@request" }],
        },
      },
      agent,
    ),
  ).rejects.toMatchObject({ kind: "invalid_input" });
});

it("replaces a corrected preference without affecting independent preferences", async () => {
  const preference = (body: string) => ({ ...content(body), title: "Coding language preference" });
  const python = preference("Use Python by default for coding");
  const go = preference("Use Go by default for coding");
  const rust = preference("I also like writing command-line tools in Rust");
  const otherProject = { ...agent, projectId: "project-b" };
  const { record: original } = await call("write", { content: { ...python, pinned: true } }, agent);
  const { record: independent } = await call("write", { content: rust }, user);
  const { record: other } = await call("write", { content: python }, otherProject);

  const search = await call("agent.search", { q: "coding language", scope: "project" }, agent);
  expect(search.records.map((record: MemoryRecord) => record.id).sort()).toEqual(
    [original.id, independent.id].sort(),
  );
  const { record } = await call("read", { id: original.id }, agent);
  const blocked = await call("write", { operation: "append", content: go }, agent);
  expect(blocked).toMatchObject({
    outcome: "possible_conflict",
    candidates: expect.arrayContaining([
      expect.objectContaining({
        id: original.id,
        revision: original.revision,
        contentHash: original.contentHash,
      }),
    ]),
  });
  expect(blocked.candidates.map(({ id }: { id: string }) => id)).not.toContain(other.id);
  const before = await call("recall", { q: "coding language" }, agent);
  expect(before.records.map(({ body }: MemoryRecord) => body).sort()).toEqual(
    [python.body, rust.body].sort(),
  );
  const correction = {
    operation: "replace",
    id: record.id,
    expectedRevision: record.revision,
    contentHash: record.contentHash,
    content: go,
  };
  await expect(call("write", correction, agent)).resolves.toMatchObject({
    record: { id: original.id, body: go.body, revision: original.revision + 1, pinned: true },
  });
  await expect(call("write", correction, agent)).rejects.toMatchObject({ kind: "conflict" });

  const recalled = await call("recall", { q: "coding language" }, agent);
  expect(recalled.records.map(({ body }: MemoryRecord) => body).sort()).toEqual(
    [go.body, rust.body].sort(),
  );
  const history = await call("history", { id: original.id });
  expect(history.revisions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: original.id, revision: original.revision, body: python.body }),
      expect.objectContaining({ id: original.id, revision: original.revision + 1, body: go.body }),
    ]),
  );
  await expect(call("read", { id: other.id }, otherProject)).resolves.toMatchObject({
    record: { body: python.body, revision: other.revision },
  });
});

it.each([
  ["Editor", "Vim", "Emacs"],
  ["Tool", "R", "C"],
])(
  "checks the exact short title %s before appending a different value",
  async (title, first, second) => {
    const original = (
      await call("write", { content: { ...content(first), title, pinned: true } }, agent)
    ).record;
    const next = { ...content(second), title };
    const blocked = await call("write", { content: next }, agent);
    expect(blocked).toEqual({
      outcome: "possible_conflict",
      candidates: [
        {
          id: original.id,
          revision: original.revision,
          contentHash: original.contentHash,
          title,
          kind: original.kind,
          preview: first,
        },
      ],
    });
    expect((await call("list", { status: "active" }, agent)).records).toEqual([original]);

    const confirmed = await call(
      "write",
      { content: next, acknowledgedCandidates: blocked.candidates },
      agent,
    );
    expect(confirmed.record).toMatchObject({ title, body: second, revision: 1, status: "active" });
    expect(confirmed.record.id).not.toBe(original.id);
    await expect(call("read", { id: original.id }, agent)).resolves.toEqual({ record: original });
  },
);

it("rechecks candidate versions and new matches before saving an acknowledged append", async () => {
  const preference = (title: string, body: string) => ({ ...content(body), title });
  const python = preference(
    "Coding language preference",
    "I prefer Python when writing application code",
  );
  const paraphrase = preference(
    "Preferred coding language",
    "I like writing application code in Python",
  );
  const go = preference("Coding language preference", "I also like writing application code in Go");
  const { record: original } = await call("write", { content: python }, agent);
  await expect(
    call("write", { content: { ...python, body: ` ${python.body} ` } }, agent),
  ).resolves.toMatchObject({ record: { id: original.id } });
  await expect(call("write", { content: paraphrase }, agent)).resolves.toMatchObject({
    outcome: "possible_conflict",
    candidates: [{ id: original.id }],
  });

  const initial = await call("write", { content: go, operationKey: "initial" }, agent);
  expect(initial.candidates).toHaveLength(1);
  const { record: revised } = await call(
    "write",
    {
      operation: "replace",
      id: original.id,
      expectedRevision: original.revision,
      contentHash: original.contentHash,
      content: { ...python, body: "I prefer Python when writing application code and unit tests" },
    },
    agent,
  );
  const retry = (acknowledgedCandidates: unknown, operationKey: string) =>
    call("write", { content: go, acknowledgedCandidates, operationKey }, agent);
  const afterRevision = await retry(initial.candidates, "stale");
  expect(afterRevision).toMatchObject({
    outcome: "possible_conflict",
    candidates: [{ id: revised.id, revision: revised.revision, contentHash: revised.contentHash }],
  });

  const { record: rust } = await call(
    "write",
    {
      content: preference(
        "Coding language preference",
        "I also like writing application code in Rust",
      ),
    },
    user,
  );
  const afterAddition = await retry(afterRevision.candidates, "new-match");
  expect(afterAddition.outcome).toBe("possible_conflict");
  expect(afterAddition.candidates.map(({ id }: { id: string }) => id).sort()).toEqual(
    [original.id, rust.id].sort(),
  );
  expect((await call("recall", { q: "coding language" }, agent)).records).toHaveLength(2);
  const acknowledged = [...afterAddition.candidates].reverse();
  const saved = await retry(acknowledged, "confirmed");
  expect(saved.record).toMatchObject({ body: go.body, revision: 1, status: "active" });
  expect(saved.record.id).not.toBe(original.id);
  await expect(retry(acknowledged, "confirmed")).resolves.toEqual(saved);
  expect((await call("recall", { q: "coding language" }, agent)).records).toHaveLength(3);
});

it("keeps related scientific content on the evidence and review path", async () => {
  const title = "Project model evaluation decision";
  const { record: current } = await call(
    "write",
    {
      content: { ...content("Evaluate the project model against the baseline", "decision"), title },
    },
    agent,
  );
  const claim = {
    ...content(
      "Results show that the project model significantly outperforms the baseline",
      "decision",
    ),
    title,
  };
  await expect(call("write", { content: claim }, agent)).rejects.toMatchObject({
    kind: "invalid_input",
  });
  await expect(
    call(
      "write",
      {
        content: { ...claim, sources: [{ kind: "file", locator: "evaluation.csv" }] },
      },
      agent,
    ),
  ).resolves.toMatchObject({ record: { status: "pending_review", reviewRequired: true } });
  const { records } = await call("recall", { q: "project model evaluation" }, agent);
  expect(records.map(({ id }: MemoryRecord) => id)).toEqual([current.id]);
});

it("recalls applicable core memory and only related unpinned records", async () => {
  const writeRecord = async (value: Record<string, unknown>) =>
    (await call("write", { content: value })).record;
  const core = await writeRecord({
    ...content("Reply in Chinese", "preference", "profile"),
    pinned: true,
  });
  const profile = await writeRecord(
    content("Plot defaults use a colorblind palette", "workflow", "profile"),
  );
  const unrelated = await writeRecord(
    content("Format tables in Markdown", "preference", "profile"),
  );
  const project = await writeRecord(content("Plot output uses SVG", "decision"));
  const pending = await writeRecord({
    ...content("The result is reproducible", "finding"),
    pinned: true,
  });
  expect(
    (await call("recall", { q: "hello" }, agent)).records.map((record: MemoryRecord) => record.id),
  ).toEqual([core.id]);
  const ids = (await call("recall", { q: "plot palette output" }, agent)).records.map(
    (record: MemoryRecord) => record.id,
  );
  expect(ids[0]).toBe(core.id);
  expect(new Set(ids.slice(1))).toEqual(new Set([profile.id, project.id]));
  expect(ids).not.toContain(unrelated.id);
  expect(ids).not.toContain(pending.id);
  expect(
    (
      await call("recall", { q: "plot palette output" }, { ...agent, projectId: "project-b" })
    ).records.map((record: MemoryRecord) => record.id),
  ).toEqual([core.id, profile.id]);
});

it("moves a record between subjects and restores archived pending records without adopting them", async () => {
  const pending = await write("Observed a dataset-specific difference", "finding");
  const archived = (
    await call("archive.batch", {
      records: [
        { id: pending.id, expectedRevision: pending.revision, contentHash: pending.contentHash },
      ],
    })
  ).records[0];
  const restored = (
    await call("restore", {
      id: archived.id,
      expectedRevision: archived.revision,
      contentHash: archived.contentHash,
    })
  ).record;
  expect(restored).toMatchObject({ status: "pending_review", reviewStatus: "pending" });
  const current = await write();
  const moved = (
    await call("write", {
      id: current.id,
      expectedRevision: current.revision,
      contentHash: current.contentHash,
      operation: "replace",
      content: content(current.body, current.kind, "profile"),
    })
  ).record;
  expect(moved.id).toBe(current.id);
  expect(moved.projectId).toBeUndefined();
  expect(
    (await call("read", { id: current.id }, { ...user, projectId: "project-b" })).record.scope,
  ).toBe("profile");
  expect((await call("history", { id: current.id })).revisions).toHaveLength(2);
});

it("allows explicit writes with proactive memory off and user management with memory disabled", async () => {
  await settings((value) => {
    value.proactive = false;
  });
  const record = await write();
  await settings((value) => {
    value.enabled = false;
  });
  expect((await call("recall", { q: "中文" }, agent)).records).toEqual([]);
  await expect(call("agent.search", { q: "中文" }, agent)).rejects.toMatchObject({
    kind: "conflict",
  });
  await expect(call("read", { id: record.id }, agent)).rejects.toMatchObject({ kind: "conflict" });
  await expect(
    call("write", { content: content("User prefers English") }, agent),
  ).rejects.toMatchObject({ kind: "conflict" });
  expect((await call("write", { content: content("User prefers English") })).record.status).toBe(
    "active",
  );
  await call("delete", {
    id: record.id,
    expectedRevision: record.revision,
    contentHash: record.contentHash,
  });
});

it("migrates the v10 database without discarding scientific records, evidence or approved hashes", async () => {
  const { loadMigrations } = await import("../storage/sqlite/migrations.js");
  const migrations = await loadMigrations();
  const path = join(root, "pre-proactive.sqlite");
  const legacy = new SqliteStateStore({
    path,
    migrations: migrations.filter((item) => item.version <= 10),
  });
  stores.push(legacy);
  await legacy.start();
  const evidence = {
    kind: "file",
    locator: "original.csv",
    projectId: user.projectId,
    digest: "a".repeat(64),
  };
  async function seed(
    id: string,
    scope: string,
    fields: Record<string, unknown>,
    sources = [evidence],
  ) {
    const value = {
      ...content("Observed measurement with original units", "finding", scope),
      ...fields,
      id,
      ownerId: user.ownerId,
      projectId: user.projectId,
      sources,
      origin: "background_extractor",
      status: "active",
      revision: 1,
      contentHash: "original-hash",
      reviewRequired: true,
      reviewStatus: "approved",
      approvedContentHash: "original-hash",
      createdAt: 1000,
      updatedAt: 1000,
    };
    await legacy.run("INSERT INTO memory_records VALUES(?,?,?,?,?,?,?,?,?,?)", [
      id,
      user.ownerId,
      user.projectId,
      scope,
      scope === "frame" ? "session-old" : null,
      null,
      value.status,
      value.revision,
      value.contentHash,
      JSON.stringify(value),
    ]);
    await legacy.run("INSERT INTO memory_revisions VALUES(?,?,?,?)", [
      id,
      1,
      value.contentHash,
      JSON.stringify(value),
    ]);
    for (const source of sources)
      await legacy.run("INSERT INTO memory_sources VALUES(?,?,?)", [id, 1, JSON.stringify(source)]);
    await legacy.run("INSERT INTO memory_review_events VALUES(?,?,?,?,?,?,?,?)", [
      id + "-approval",
      id,
      1,
      value.contentHash,
      user.ownerId,
      "approve",
      "smart",
      1000,
    ]);
  }
  await seed("science", "project", {});
  const artifact = { ...evidence, kind: "artifact", locator: "plot", version: "2" };
  await seed("artifact", "artifact", { artifactId: "plot" }, [
    artifact,
    artifact,
    { ...artifact, digest: "" },
  ]);
  await seed("unverified", "artifact", { artifactId: "missing", artifactVersionId: "1" });
  await seed("frame", "frame", { subjectFrameId: "session-old" });
  await legacy.run("INSERT INTO memory_settings VALUES(?,?,?)", [
    user.ownerId,
    7,
    '{"enabled":false,"extraction":{"enabled":true}}',
  ]);
  await legacy.close();
  const upgraded = new SqliteStateStore({ path });
  stores.push(upgraded);
  await upgraded.start();
  const command = (action: string, input: Record<string, unknown> = {}) =>
    upgraded.memory<any>({ action, context: user, input });
  expect(await command("settings")).toEqual({ enabled: false, proactive: true, revision: 7 });
  expect((await command("read", { id: "science" })).record).toMatchObject({
    id: "science",
    pinned: false,
    scope: "project",
    status: "active",
    approvedContentHash: "original-hash",
    sources: [evidence],
  });
  expect((await command("history", { id: "science" })).reviews).toHaveLength(1);
  expect((await command("read", { id: "artifact" })).record).toMatchObject({
    scope: "project",
    status: "active",
    approvedContentHash: "original-hash",
    sources: [artifact],
  });
  expect((await command("read", { id: "unverified" })).record).toMatchObject({
    status: "needs_review",
    reviewRequired: true,
    reviewStatus: "stale",
    sources: [evidence, { kind: "artifact", locator: "missing", version: "1" }],
  });
  expect((await command("read", { id: "frame" })).record).toMatchObject({
    scope: "project",
    status: "archived",
  });
  for (const id of ["artifact", "unverified"]) {
    const rows = await upgraded.all<{ data: string }>(
      "SELECT data FROM memory_sources WHERE record_id=? AND revision=1 ORDER BY rowid",
      [id],
    );
    const { record } = await command("read", { id });
    expect(rows.map((row) => JSON.parse(row.data))).toEqual(record.sources);
    expect((await command("history", { id })).revisions[0].sources).toEqual(record.sources);
  }
  await mkdir(join(root, ".pi-science"));
  await writeFile(
    join(root, ".pi-science", "artifacts.jsonl"),
    JSON.stringify({ artifact_id: "plot", version: 2, sha256: artifact.digest }) + "\n",
  );
  await command("settings.update", {
    expectedRevision: 7,
    settings: { enabled: true, proactive: true },
  });
  const service = new MemoryService(
    upgraded,
    new WorkspaceRepository(upgraded),
    { findSession: async () => null, messages: async () => [] },
    { get: async () => null, list: async () => [] },
  );
  const recalled = await service.recall(root, user, { q: "original units" });
  expect(recalled.records.map((row) => row.id)).toContain("artifact");
  expect((await command("read", { id: "artifact" })).record.status).toBe("active");
  expect(await upgraded.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("adopts a content proposal without reverting a subsequent pin", async () => {
  const record = await write("Observed a dataset-specific difference", "finding");
  const version = {
    id: record.id,
    expectedRevision: record.revision,
    contentHash: record.contentHash,
  };
  await call("approve", version);
  const { proposal } = await call("write", {
    ...version,
    operation: "replace",
    content: content("Observed a dataset-specific effect", "finding"),
  });
  await call("pin", { ...version, pinned: true });
  await call("approve", {
    proposalId: proposal.id,
    expectedRevision: proposal.expectedRevision,
    contentHash: proposal.contentHash,
  });
  expect((await call("read", { id: record.id })).record).toMatchObject({
    body: "Observed a dataset-specific effect",
    pinned: true,
    status: "active",
  });
});

it.each([
  {
    restriction: "global",
    legacy: { enabled: true, recall: { enabled: false } },
    enabled: false,
    notice: true,
  },
  { restriction: "project", legacy: undefined, enabled: false, notice: true },
  { restriction: "category", legacy: { enabled: true }, enabled: false, notice: true },
  {
    restriction: "none",
    legacy: { enabled: true, recall: { enabled: true } },
    enabled: true,
    notice: false,
  },
  {
    restriction: "disabled",
    legacy: { enabled: false, recall: { enabled: false } },
    enabled: false,
    notice: false,
  },
])(
  "preserves recall authorization and management after a $restriction legacy setting",
  async ({ restriction, legacy: settings, enabled, notice }) => {
    const { loadMigrations } = await import("../storage/sqlite/migrations.js");
    const path = join(root, "legacy-recall.sqlite");
    const legacy = new SqliteStateStore({
      path,
      migrations: (await loadMigrations()).filter((migration) => migration.version <= 10),
    });
    stores.push(legacy);
    await legacy.start();
    if (settings) {
      await legacy.run("INSERT INTO memory_settings VALUES(?,?,?)", [
        user.ownerId,
        5,
        JSON.stringify(settings),
      ]);
    }
    if (restriction === "project") {
      await legacy.run("INSERT INTO memory_project_settings VALUES(?,?,0)", [
        user.ownerId,
        "another-project",
      ]);
    }
    if (restriction === "category") {
      await legacy.run("INSERT INTO memory_categories VALUES(?,?,?,0)", [
        "category-a",
        user.ownerId,
        "Private",
      ]);
    }

    const record = {
      ...content("Use local color palettes"),
      ...(restriction === "category" ? { categoryId: "category-a" } : {}),
      id: "legacy-record",
      ownerId: user.ownerId,
      projectId: user.projectId,
      pinned: true,
      status: "active",
      revision: 1,
      contentHash: "legacy-hash",
      reviewStatus: "approved",
      origin: "user",
      createdAt: 1000,
      updatedAt: 1000,
    };
    const data = JSON.stringify(record);
    await legacy.run("INSERT INTO memory_records VALUES(?,?,?,?,?,?,?,?,?,?)", [
      record.id,
      user.ownerId,
      user.projectId,
      record.scope,
      null,
      null,
      record.status,
      1,
      record.contentHash,
      data,
    ]);
    await legacy.run("INSERT INTO memory_revisions VALUES(?,?,?,?)", [
      record.id,
      1,
      record.contentHash,
      data,
    ]);
    await legacy.run("INSERT INTO memory_sources VALUES(?,?,?)", [
      record.id,
      1,
      JSON.stringify(record.sources[0]),
    ]);
    await legacy.close();

    store = new SqliteStateStore({ path });
    stores.push(store);
    await store.start();
    const revision = settings ? 5 : 0;
    expect(await call("settings")).toEqual({
      enabled,
      proactive: true,
      revision,
      ...(notice ? { reauthorizationRequired: true } : {}),
    });
    const recall = () => call("recall", { q: "color palettes" }, agent);
    expect((await recall()).records.map((item: MemoryRecord) => item.id)).toEqual(
      enabled ? [record.id] : [],
    );
    if (!enabled) {
      await expect(call("read", { id: record.id }, agent)).rejects.toMatchObject({
        kind: "conflict",
      });
      await expect(call("write", { content: content() }, agent)).rejects.toMatchObject({
        kind: "conflict",
      });
    }
    expect((await call("browse")).records).toEqual([
      expect.objectContaining({ id: record.id, sources: record.sources }),
    ]);
    expect((await call("history", { id: record.id })).revisions).toHaveLength(1);
    if (notice) {
      await expect(
        call("settings.update", {
          expectedRevision: revision,
          settings: { proactive: false },
        }),
      ).rejects.toMatchObject({ kind: "invalid_input" });
      expect(
        (
          await call("pin", {
            id: record.id,
            expectedRevision: record.revision,
            contentHash: record.contentHash,
            pinned: true,
          })
        ).record,
      ).toMatchObject({ id: record.id, pinned: true, sources: record.sources });
      expect(
        await call("settings.update", {
          expectedRevision: revision,
          settings: { enabled: false, proactive: false },
        }),
      ).toMatchObject({ reauthorizationRequired: true });
      expect(
        await call("settings.update", {
          expectedRevision: revision + 1,
          settings: { enabled: true, proactive: false },
        }),
      ).toEqual({ enabled: true, proactive: false, revision: revision + 2 });
      expect((await recall()).records).toEqual([expect.objectContaining({ id: record.id })]);
    }
  },
);
