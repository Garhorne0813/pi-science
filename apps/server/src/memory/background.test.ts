import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStateStore } from "../storage/sqlite/state-store.js";
import { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import { MemoryService } from "./service.js";
import { MemoryBackground, type BackgroundModel } from "./background.js";
import { pickContent } from "./repository.js";
import type { MemoryContext } from "./schema.js";

let cwd: string;
let store: SqliteStateStore;
let service: MemoryService;
let background: MemoryBackground;
let model: ReturnType<typeof vi.fn<BackgroundModel>>;
let context: MemoryContext;
const content = {
  scope: "project", kind: "workflow", title: "Chart export", body: "Store generated SVG plots under figures/.",
  evidenceLevel: "user_stated",
} as const;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "memory-background-"));
  await mkdir(join(cwd, ".pi-science"));
  store = new SqliteStateStore({ path: join(cwd, "state.sqlite") });
  service = new MemoryService(store, new WorkspaceRepository(store), {
    findPath: vi.fn(async () => "transcript"),
    messages: vi.fn(async () => [{ id: "report", role: "assistant", content: [] }]),
  }, { get: vi.fn(), list: vi.fn() });
  context = (await service.context(cwd)).context;
  model = vi.fn(async () => ({ outputs: [], tokens: 10, costUsd: 0, model: "test/default" }));
  background = new MemoryBackground(service, { hasActiveOperations: async () => false }, { list: async () => [] }, model);
});
afterEach(async () => {
  await background.stop();
  await store.close();
  await rm(cwd, { recursive: true, force: true });
});

it("only organizes existing records on request and applies a low risk proposal explicitly", async () => {
  const { record } = await service.command(context, "write", { content });
  expect(record).toBeDefined();
  await background.tick();
  expect(model).not.toHaveBeenCalled();

  model.mockResolvedValueOnce({
    outputs: [{
      id: record!.id, expectedRevision: record!.revision, contentHash: record!.contentHash,
      operation: "replace", content: { ...pickContent(record!), body: record!.body + " " },
    }],
    tokens: 20, costUsd: 0, model: "test/default",
  });
  const run = await background.enqueue(context, cwd);
  await vi.waitFor(async () => {
    expect((await service.command(context, "run.get", { id: run.id })).status).toBe("completed");
  });
  const [proposal] = (await service.command(context, "reviews")).proposals;
  expect(proposal?.runId).toBe(run.id);
  expect((await service.command(context, "read", { id: record!.id })).record.revision).toBe(record!.revision);
  expect(await service.command(context, "run.apply", { id: run.id })).toEqual({ applied: 1 });
  expect(await service.command(context, "run.apply", { id: run.id })).toEqual({ applied: 0 });
});

it("keeps report review available with Memory disabled and validates report provenance", async () => {
  await service.command(context, "settings.update", { settings: { enabled: false, proactive: false }, expectedRevision: 0 });
  model.mockResolvedValueOnce({
    outputs: [{ content: {
      ...content, title: "Unverified evidence", body: "An execution claim has no matching record.",
      kind: "finding", evidenceLevel: "inferred", sources: [{ kind: "message", locator: "report" }],
    } }],
    tokens: 50, costUsd: 0, model: "test/default",
  });
  const report = { id: "report", role: "assistant", text: "A scientific report" };
  const ctx = { ...context, sessionId: "session" };
  const run = await background.enqueueScienceReview(ctx, cwd, report, "No execution records");
  await vi.waitFor(async () => {
    expect((await service.command(context, "run.get", { id: run.id })).status).toBe("completed");
  });
  expect((await background.enqueueScienceReview(ctx, cwd, report, "No execution records")).id).toBe(run.id);
  expect(model).toHaveBeenCalledOnce();
  expect((await service.command(context, "reviews")).records[0]).toMatchObject({
    origin: "science_review", status: "pending_review",
    sources: [{ kind: "message", locator: "session@report" }],
  });
});


it("skips a Dream target that became stale after collection", async () => {
  const { record } = await service.command(context, "write", { content });
  const original = record!;
  const version = { id: original.id, expectedRevision: original.revision, contentHash: original.contentHash };
  model.mockImplementationOnce(async () => {
    await service.command(context, "mark.stale", version);
    return {
      outputs: [{ ...version, operation: "replace", content: { ...pickContent(original), body: "Shorter note" } }],
      tokens: 20, costUsd: 0, model: "test/default",
    };
  });
  const run = await background.enqueue(context, cwd);
  await vi.waitFor(async () => {
    expect((await service.command(context, "run.get", { id: run.id })).status).toBe("completed");
  });
  expect((await service.command(context, "read", { id: original.id })).record).toMatchObject({
    status: "needs_review", revision: original.revision, body: original.body,
  });
  expect((await service.command(context, "history", { id: original.id })).revisions).toHaveLength(1);
  expect((await service.command(context, "reviews")).proposals).toEqual([]);
});
