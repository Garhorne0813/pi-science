import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "./state-store.js";

const roots: string[] = [];
const stores: SqliteStateStore[] = [];

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== "linux")("SQLite native I/O failures", () => {
  it("surfaces SQLITE_IOERR and keeps the committed revision across reopen", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-io-error-")));
    roots.push(root);
    const databasePath = join(root, "state.sqlite");
    const trigger = join(root, "fail-sync");
    const library = join(root, "io-error.so");
    execFileSync(
      process.env.CC ?? "cc",
      [
        "-shared",
        "-fPIC",
        "-O2",
        "-o",
        library,
        fileURLToPath(new URL("./test-fixtures/io-error-preload.c", import.meta.url)),
        "-ldl",
      ],
      { stdio: "pipe" },
    );

    const childScript = `
        import { existsSync, writeSync } from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        import { SqliteStateStore } from ${JSON.stringify(new URL("./state-store.ts", import.meta.url).href)};
        const [path, trigger] = process.argv.slice(1);
        const store = new SqliteStateStore({ path });
        await store.start();
        await store.run("CREATE TABLE io_fixture (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
        await store.run("INSERT INTO io_fixture VALUES (1, 'committed')");
        writeSync(1, "ready\\n");
        while (!existsSync(trigger)) await delay(5);
        let result;
        try {
          await store.run("INSERT INTO io_fixture VALUES (2, 'uncommitted')");
          result = { ok: true };
        } catch (error) {
          result = { ok: false, code: error?.code, message: error?.message };
        }
        writeSync(1, "result:" + JSON.stringify(result) + "\\n");
        process.exit(0);
      `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", childScript, databasePath, trigger],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LD_PRELOAD: library, PI_SCIENCE_EIO_TRIGGER: trigger },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
    const exit = once(child, "exit");
    try {
      const deadline = Date.now() + 30_000;
      while (!stdout.includes("ready\n") && Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(10);
      }
      expect(
        stdout,
        `child failed to become ready\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      ).toContain("ready\n");
      await writeFile(trigger, "");
      const [code] = (await exit) as [number | null, NodeJS.Signals | null];
      expect(code, `child failed\nstdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0);
      const line = stdout.split("\n").find((entry) => entry.startsWith("result:"));
      expect(line, stdout).toBeDefined();
      expect(JSON.parse(line!.slice("result:".length))).toMatchObject({
        ok: false,
        code: "SQLITE_IOERR",
      });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill("SIGKILL");
        await done.catch(() => undefined);
      }
    }

    const reopened = new SqliteStateStore({ path: databasePath });
    stores.push(reopened);
    await reopened.start();
    expect(await reopened.all("SELECT id, value FROM io_fixture ORDER BY id")).toEqual([
      { id: 1, value: "committed" },
    ]);
    expect(await reopened.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(await reopened.all("PRAGMA foreign_key_check")).toEqual([]);
  }, 60_000);
});
