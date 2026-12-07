import { SqliteAdmissionError } from "../../storage/sqlite/errors.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionTitleRepository } from "./session-titles.js";

const cleanup: string[] = [];
let store: SqliteStateStore;

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `pi-science-titles-${Date.now()}-`));
  cleanup.push(dir);
  return dir;
}

beforeEach(async () => {
  store = new SqliteStateStore({
    path: join(await workspace(), "state.sqlite"),
    separateReader: true,
  });
  await store.start();
});

afterEach(async () => {
  await store.close();
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SessionTitleRepository", () => {
  it("returns an empty map when no titles were stored", async () => {
    const repo = new SessionTitleRepository(store);
    const titles = await repo.getTitles(await workspace());
    expect(titles.size).toBe(0);
  });

  it("upserts a title (later write wins for the same session)", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    await repo.setTitle(cwd, "s1", "first");
    await repo.setTitle(cwd, "s1", "second");
    await repo.setTitle(cwd, "s2", "other");
    const titles = await repo.getTitles(cwd);
    expect(titles.get("s1")).toBe("second");
    expect(titles.get("s2")).toBe("other");
    expect(titles.size).toBe(2);
    const raw = await store.all("SELECT session_id, title FROM session_titles ORDER BY session_id");
    expect(raw).toEqual([
      { session_id: "s1", title: "second" },
      { session_id: "s2", title: "other" },
    ]);
  });

  it("deletes a title for a session and keeps the others", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    await repo.setTitle(cwd, "s1", "one");
    await repo.setTitle(cwd, "s2", "two");
    await repo.deleteTitle(cwd, "s1");
    const titles = await repo.getTitles(cwd);
    expect(titles.has("s1")).toBe(false);
    expect(titles.get("s2")).toBe("two");
  });

  it("is isolated per workspace", async () => {
    const repo = new SessionTitleRepository(store);
    const a = await workspace();
    const b = await workspace();
    await repo.setTitle(a, "s1", "in-a");
    expect((await repo.getTitles(b)).size).toBe(0);
    expect((await repo.getTitles(a)).get("s1")).toBe("in-a");
  });

  it("retains revisions and a delete tombstone across reopen", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const late = repo.beginGeneration(cwd, "s2", "automatic");
    await repo.setTitle(cwd, "s1", "one");
    await repo.setTitle(cwd, "s1", "one-updated");
    await repo.deleteTitle(cwd, "s2");
    await store.close();
    await store.start();
    const reopened = new SessionTitleRepository(store);
    expect(await reopened.getTitleEntry(cwd, "s1")).toEqual({ title: "one-updated", revision: 2 });
    expect(await reopened.getTitleEntry(cwd, "s2")).toBeNull();
    expect(await repo.commitGeneratedTitle(cwd, "s2", "late", late, 0)).toMatchObject({
      applied: false,
      reason: "gone",
    });
    await expect(reopened.setTitle(cwd, "s2", "late manual")).rejects.toMatchObject({
      code: "session_not_found",
    });
  });

  it("starts a fresh session at revision 0 and bumps it on every write", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    expect(await repo.getTitleEntry(cwd, "s1")).toBeNull();
    await repo.setTitle(cwd, "s1", "first");
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "first", revision: 1 });
    await repo.setTitle(cwd, "s1", "second");
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "second", revision: 2 });
  });

  it("leaves the pre-cutover journal in place and uses the fresh database", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    const path = join(cwd, ".pi-science", "session-titles.jsonl");
    const legacy = '{"session_id":"legacy","title":"Old title"}\n';
    await writeFile(path, legacy);
    expect(await repo.getTitleEntry(cwd, "legacy")).toBeNull();
    await repo.setTitle(cwd, "legacy", "New title");
    expect(await repo.getTitleEntry(cwd, "legacy")).toEqual({ title: "New title", revision: 1 });
    expect(await readFile(path, "utf8")).toBe(legacy);
  });

  it("applies a conditional write on an equal revision", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    await repo.setTitle(cwd, "s1", "base");
    const entry = await repo.getTitleEntry(cwd, "s1");
    expect(
      await repo.commitGeneratedTitle(
        cwd,
        "s1",
        "generated",
        repo.beginGeneration(cwd, "s1", "automatic"),
        entry!.revision,
      ),
    ).toEqual({ applied: true, revision: 2 });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "generated", revision: 2 });
  });

  it("refuses a stale conditional write without changing the title or revision", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    await repo.setTitle(cwd, "s1", "manual");
    expect(
      await repo.commitGeneratedTitle(
        cwd,
        "s1",
        "late generated",
        repo.beginGeneration(cwd, "s1", "automatic"),
        0,
      ),
    ).toMatchObject({ applied: false, revision: 1, reason: "stale" });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "manual", revision: 1 });
  });

  it("refuses a conditional write for a session that has no record yet from a stale expectation", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    expect(
      await repo.commitGeneratedTitle(
        cwd,
        "missing",
        "generated",
        repo.beginGeneration(cwd, "missing", "automatic"),
        3,
      ),
    ).toMatchObject({ applied: false, revision: 0, reason: "stale" });
    expect(await repo.getTitleEntry(cwd, "missing")).toBeNull();
  });

  it("refuses a conditional write whose guard no longer allows it and says why", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    await repo.setTitle(cwd, "s1", "kept");
    expect(
      await repo.commitGeneratedTitle(
        cwd,
        "s1",
        "generated",
        repo.beginGeneration(cwd, "s1", "automatic"),
        1,
        async () => false,
      ),
    ).toMatchObject({ applied: false, reason: "gone" });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "kept", revision: 1 });
  });

  it("initializes a title only when the session has none", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    expect(await repo.createTitle(cwd, "s1", "derived")).toEqual({
      applied: true,
      title: "derived",
    });
    expect(await repo.createTitle(cwd, "s1", "another browser's guess")).toEqual({
      applied: false,
      title: "derived",
    });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "derived", revision: 1 });
  });

  it("drops an automatic result once a manual regenerate has started", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const auto = repo.beginGeneration(cwd, "s1", "automatic");
    const manual = repo.beginGeneration(cwd, "s1", "manual");
    // The automatic generation finishes first, but the user already asked again,
    // so its result is not the one they want.
    expect(await repo.commitGeneratedTitle(cwd, "s1", "auto", auto, 0)).toMatchObject({
      applied: false,
      reason: "stale",
    });
    expect(await repo.commitGeneratedTitle(cwd, "s1", "manual", manual, 0)).toEqual({
      applied: true,
      revision: 1,
    });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "manual", revision: 1 });
  });

  it("refuses the automatic result that finishes after the manual one", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const auto = repo.beginGeneration(cwd, "s1", "automatic");
    const manual = repo.beginGeneration(cwd, "s1", "manual");
    expect(await repo.commitGeneratedTitle(cwd, "s1", "manual", manual, 0)).toEqual({
      applied: true,
      revision: 1,
    });
    expect(await repo.commitGeneratedTitle(cwd, "s1", "auto", auto, 0)).toMatchObject({
      applied: false,
      reason: "stale",
    });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "manual", revision: 1 });
  });

  it("keeps late writes fenced while a successful Core deletion awaits a rejected tombstone", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const id = "session";
    await repo.setTitle(cwd, id, "original");
    const claim = repo.beginGeneration(cwd, id, "manual");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removeCore = vi.fn(async () => {
      await gate;
      return { success: true };
    });
    vi.spyOn(store, "run").mockRejectedValueOnce(new SqliteAdmissionError("SQLITE_OVERLOADED"));
    const removed = expect(repo.deleteSession(cwd, id, removeCore)).rejects.toMatchObject({
      code: "SQLITE_OVERLOADED",
    });
    const latePut = expect(repo.setTitle(cwd, id, "late manual")).rejects.toMatchObject({
      code: "session_not_found",
    });
    const lateGeneration = repo.commitGeneratedTitle(cwd, id, "late generated", claim, 1);
    release();
    await removed;
    await latePut;
    expect(await lateGeneration).toMatchObject({ applied: false, reason: "gone" });
    expect(await repo.getTitleEntry(cwd, id)).toBeNull();
    expect((await repo.getTitles(cwd)).has(id)).toBe(false);
    expect(
      await store.get("SELECT title, deleted FROM session_titles WHERE session_id = ?", [id]),
    ).toEqual({ title: "original", deleted: 0 });

    // A later DELETE heals the missing tombstone even if Core already reports the session gone.
    await repo.deleteSession(cwd, id, async () => ({ success: false }));
    expect(
      await store.get("SELECT title, deleted FROM session_titles WHERE session_id = ?", [id]),
    ).toEqual({ title: "", deleted: 1 });
    await expect(repo.setTitle(cwd, id, "late again")).rejects.toMatchObject({
      code: "session_not_found",
    });
  });

  it("fences a deletion that commits between the generation guard and its write", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const id = "session";
    await repo.setTitle(cwd, id, "original");
    const claim = repo.beginGeneration(cwd, id, "manual");
    const result = await repo.commitGeneratedTitle(cwd, id, "stale", claim, 1, async () => {
      await repo.deleteTitle(cwd, id);
      return true;
    });
    expect(result).toEqual({ applied: false, revision: 2, reason: "gone" });
    expect(await repo.getTitleEntry(cwd, id)).toBeNull();
  });

  it("commits only one of two writes with the same expected revision", async () => {
    const first = new SessionTitleRepository(store);
    const second = new SessionTitleRepository(store);
    const cwd = await workspace();
    const id = "session";
    await first.setTitle(cwd, id, "original");
    const results = await Promise.all([
      first.commitGeneratedTitle(cwd, id, "first", first.beginGeneration(cwd, id, "manual"), 1),
      second.commitGeneratedTitle(cwd, id, "second", second.beginGeneration(cwd, id, "manual"), 1),
    ]);
    expect(results.filter((result) => result.applied)).toHaveLength(1);
    expect(await first.getTitleEntry(cwd, id)).toMatchObject({ revision: 2 });
  });

  it("keeps a hand-written title that lands while a generation runs", async () => {
    const repo = new SessionTitleRepository(store);
    const cwd = await workspace();
    const manual = repo.beginGeneration(cwd, "s1", "manual");
    await repo.setTitle(cwd, "s1", "typed by hand");
    expect(await repo.commitGeneratedTitle(cwd, "s1", "generated", manual, 0)).toMatchObject({
      applied: false,
      reason: "stale",
    });
    expect(await repo.getTitleEntry(cwd, "s1")).toEqual({ title: "typed by hand", revision: 1 });
  });
});
