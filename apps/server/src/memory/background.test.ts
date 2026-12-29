import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStateStore } from "../storage/sqlite/state-store.js";
import { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { MemoryService } from "./service.js";
import { MemoryBackground, type BackgroundModel } from "./background.js";
import { pickContent } from "./repository.js";
import type { MemoryContext, MemoryRecord } from "./schema.js";

let cwd: string;
let store: SqliteStateStore;
let service: MemoryService;
let background: MemoryBackground;
let model: ReturnType<typeof vi.fn<BackgroundModel>>;
let context: MemoryContext;
const hasActiveOperations = vi.fn(async () => false);
const content = {
  scope: "project",
  kind: "workflow",
  title: "Chart export",
  body: "Store generated SVG plots under figures/.",
  evidenceLevel: "user_stated",
} as const;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "memory-background-"));
  await mkdir(join(cwd, ".pi-science"));
  store = new SqliteStateStore({ path: join(cwd, "state.sqlite") });
  service = new MemoryService(
    store,
    new WorkspaceRepository(store),
    {
      findPath: vi.fn(async () => "transcript"),
      messages: vi.fn(async () => [{ id: "report", role: "assistant", content: [] }]),
    },
    { get: vi.fn(), list: vi.fn() },
  );
  context = (await service.context(cwd)).context;
  model = vi.fn(async () => ({ outputs: [], tokens: 10, costUsd: 0, model: "test/default" }));
  hasActiveOperations.mockReset().mockResolvedValue(false);
  background = new MemoryBackground(
    service,
    { hasActiveOperations },
    { list: async () => [] },
    model,
  );
});
afterEach(async () => {
  await background.stop();
  await store.close();
  await rm(cwd, { recursive: true, force: true });
});

function version(record: MemoryRecord) {
  return { id: record.id, expectedRevision: record.revision, contentHash: record.contentHash };
}

async function proposeRewrite(record: MemoryRecord) {
  model.mockResolvedValueOnce({
    outputs: [
      {
        ...version(record),
        operation: "replace",
        content: { ...pickContent(record), body: record.body + " " },
      },
    ],
    tokens: 20,
    costUsd: 0,
    model: "test/default",
  });
  const run = await background.enqueue(context, cwd);
  await vi.waitFor(async () => {
    expect((await service.command(context, "run.get", { id: run.id })).status).toBe("completed");
  });
  const [proposal] = (await service.command(context, "reviews")).proposals;
  expect(proposal?.runId).toBe(run.id);
  return { run, proposal: proposal! };
}

it("only organizes existing records on request and applies a low risk proposal explicitly", async () => {
  const { record } = await service.command(context, "write", { content });
  await background.tick();
  expect(model).not.toHaveBeenCalled();

  const { run } = await proposeRewrite(record!);
  expect((await service.command(context, "read", { id: record!.id })).record.revision).toBe(
    record!.revision,
  );
  expect(await service.applyRun(cwd, context, run.id)).toEqual({ applied: 1 });
  expect(await service.applyRun(cwd, context, run.id)).toEqual({ applied: 0 });
});

it.each(["file", "artifact"] as const)(
  "skips batch adoption when %s evidence changes after proposal generation",
  async (kind) => {
    const path = join(cwd, kind === "file" ? "design.txt" : ".pi-science/artifacts.jsonl");
    const artifact = { artifact_id: "chart", version: 1, sha256: "a".repeat(64) };
    await writeFile(path, kind === "file" ? "first version" : JSON.stringify(artifact));
    const validated = await service.validateContent(cwd, context, {
      ...content,
      sources:
        kind === "file"
          ? [{ kind, locator: "design.txt" }]
          : [{ kind, locator: "chart", version: "1" }],
    });
    const { record } = await service.command(context, "write", { content: validated });
    const { run, proposal } = await proposeRewrite(record!);
    await writeFile(path, kind === "file" ? "changed version" : ""); // the Artifact version was removed
    await expect(service.validateAdoption(cwd, context, proposal.candidate)).rejects.toMatchObject({
      kind: kind === "file" ? "conflict" : "invalid_input",
    });
    expect(await service.applyRun(cwd, context, run.id)).toEqual({ applied: 0 });
    expect((await service.command(context, "read", { id: record!.id })).record.revision).toBe(
      record!.revision,
    );
    expect((await service.command(context, "reviews")).proposals[0]?.status).toBe("pending");
  },
);

it("skips a batch proposal edited while its external evidence is being checked", async () => {
  const { record } = await service.command(context, "write", {
    content: { ...content, body: "Store generated SVG plots under café/." },
  });
  const { run, proposal } = await proposeRewrite(record!);
  const realValidate = service.validateAdoption.bind(service);
  let verified!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => {
    verified = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  vi.spyOn(service, "validateAdoption").mockImplementationOnce(async (...args) => {
    await realValidate(...args);
    verified();
    await gate;
  });
  const applying = service.applyRun(cwd, context, run.id);
  await started;
  try {
    const updated = await service.command(context, "proposal.update", {
      proposalId: proposal.id,
      expectedRevision: proposal.expectedRevision,
      contentHash: proposal.contentHash,
      content: { ...pickContent(proposal.candidate), body: record!.body.normalize("NFD") },
    });
    expect(updated.proposal.contentHash).not.toBe(proposal.contentHash);
  } finally {
    resume();
  }
  expect(await applying).toEqual({ applied: 0 });
  expect((await service.command(context, "read", { id: record!.id })).record.revision).toBe(
    record!.revision,
  );
});

it.each(["after claim", "during model"] as const)("yields to foreground work %s", async (stage) => {
  await service.command(context, "write", { content });
  if (stage === "after claim") {
    hasActiveOperations.mockResolvedValueOnce(false).mockResolvedValue(true);
  } else {
    model.mockImplementationOnce(async () => {
      hasActiveOperations.mockResolvedValue(true);
      return { outputs: [], tokens: 12, costUsd: 0, model: "test/default" };
    });
  }
  const run = await background.enqueue(context, cwd);
  await vi.waitFor(async () => {
    expect(await service.command(context, "run.get", { id: run.id })).toMatchObject({
      status: "failed",
      error: expect.stringContaining("yielded to active foreground work"),
      ...(stage === "during model" ? { tokens: 12 } : {}),
    });
  });
  expect(model).toHaveBeenCalledTimes(stage === "after claim" ? 0 : 1);
});

it("keeps report review available with Memory disabled and validates report provenance", async () => {
  await service.command(context, "settings.update", {
    settings: { enabled: false, proactive: false },
    expectedRevision: 0,
  });
  model.mockResolvedValueOnce({
    outputs: [
      {
        content: {
          ...content,
          title: "Unverified evidence",
          body: "An execution claim has no matching record.",
          kind: "finding",
          evidenceLevel: "inferred",
          sources: [{ kind: "message", locator: "report" }],
        },
      },
    ],
    tokens: 50,
    costUsd: 0,
    model: "test/default",
  });
  const report = { id: "report", role: "assistant", text: "A scientific report" };
  const ctx = { ...context, sessionId: "session" };
  const run = await background.enqueueScienceReview(ctx, cwd, report, "No execution records");
  await vi.waitFor(async () => {
    expect((await service.command(context, "run.get", { id: run.id })).status).toBe("completed");
  });
  expect((await background.enqueueScienceReview(ctx, cwd, report, "No execution records")).id).toBe(
    run.id,
  );
  expect(model).toHaveBeenCalledOnce();
  expect(await service.command(ctx, "run.scienceReview", { messageId: "report" })).toMatchObject({
    id: run.id,
    status: "completed",
    results: [{ record: { title: "Unverified evidence" } }],
  });
  expect(
    await service.command({ ...ctx, sessionId: "other" }, "run.scienceReview", {
      messageId: "report",
    }),
  ).toBeNull();
  expect((await service.command(context, "reviews")).records[0]).toMatchObject({
    origin: "science_review",
    status: "pending_review",
    sources: [{ kind: "message", locator: "session@report" }],
  });
});

it("skips a Dream target that became stale after collection", async () => {
  const { record } = await service.command(context, "write", { content });
  const original = record!;
  const version = {
    id: original.id,
    expectedRevision: original.revision,
    contentHash: original.contentHash,
  };
  model.mockImplementationOnce(async () => {
    await service.command(context, "mark.stale", version);
    return {
      outputs: [
        {
          ...version,
          operation: "replace",
          content: { ...pickContent(original), body: "Shorter note" },
        },
      ],
      tokens: 20,
      costUsd: 0,
      model: "test/default",
    };
  });
  const run = await background.enqueue(context, cwd);
  await vi.waitFor(async () => {
    expect((await service.command(context, "run.get", { id: run.id })).status).toBe("completed");
  });
  expect((await service.command(context, "read", { id: original.id })).record).toMatchObject({
    status: "needs_review",
    revision: original.revision,
    body: original.body,
  });
  expect((await service.command(context, "history", { id: original.id })).revisions).toHaveLength(
    1,
  );
  expect((await service.command(context, "reviews")).proposals).toEqual([]);
});

it("keeps migrated failed runs visible without replaying stripped Dream or Science Review inputs", async () => {
  const { loadMigrations } = await import("../storage/sqlite/migrations.js");
  const path = join(cwd, "legacy-runs.sqlite");
  const migrations = await loadMigrations();
  const legacy = new SqliteStateStore({
    path,
    migrations: migrations.filter((item) => item.version <= 10),
  });
  await legacy.start();
  try {
    for (const [id, kind, input] of [
      ["legacy-dream", "dream", { records: [{ id: "record", body: "Old snapshot" }] }],
      [
        "legacy-review",
        "extraction",
        { purpose: "science_review", messages: [{ text: "Old report" }], evidence: "Old evidence" },
      ],
    ] as const) {
      await legacy.run("INSERT INTO memory_dream_runs VALUES(?,?,?,?,?,?,?,?)", [
        id,
        context.ownerId,
        context.projectId,
        kind,
        id,
        "failed",
        0,
        JSON.stringify({
          id,
          kind,
          cwd,
          status: "failed",
          createdAt: 1000,
          error: "Provider failed",
          ...input,
        }),
      ]);
    }
  } finally {
    await legacy.close();
  }

  const upgraded = new SqliteStateStore({ path });
  const upgradedMemory = new MemoryService(
    upgraded,
    new WorkspaceRepository(upgraded),
    service.sessions,
    service.executions,
  );
  const upgradedBackground = new MemoryBackground(
    upgradedMemory,
    { hasActiveOperations: async () => false },
    { list: async () => [] },
    model,
  );
  try {
    await upgraded.start();
    expect((await upgradedMemory.command(context, "runs")).runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "legacy-dream",
          kind: "dream",
          status: "failed",
          retryable: false,
        }),
        expect.objectContaining({
          id: "legacy-review",
          kind: "science_review",
          status: "failed",
          retryable: false,
        }),
      ]),
    );
    for (const id of ["legacy-dream", "legacy-review"]) {
      await expect(upgradedBackground.retry(context, cwd, id)).rejects.toMatchObject({
        kind: "conflict",
      });
      expect(await upgradedMemory.command(context, "run.get", { id })).toMatchObject({
        status: "failed",
        error: "Provider failed",
        retryable: false,
      });
    }
    await upgradedBackground.tick();
    expect(model).not.toHaveBeenCalled();
  } finally {
    await upgradedBackground.stop();
    await upgraded.close();
  }
});

it("retries a failed run whose original inputs are retained", async () => {
  await service.command(context, "write", { content });
  model.mockRejectedValueOnce(new Error("Transient provider failure"));
  const run = await background.enqueue(context, cwd);
  await vi.waitFor(async () => {
    expect(await service.command(context, "run.get", { id: run.id })).toMatchObject({
      status: "failed",
      retryable: true,
    });
  });
  await background.retry(context, cwd, run.id);
  await vi.waitFor(async () => {
    expect(await service.command(context, "run.get", { id: run.id })).toMatchObject({
      status: "completed",
      retryable: false,
    });
  });
  expect(model).toHaveBeenCalledTimes(2);
  expect(model.mock.calls[1]?.[0]).toBe(model.mock.calls[0]?.[0]);
});
