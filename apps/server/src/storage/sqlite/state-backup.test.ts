import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { backupState, restoreStateBackup, verifyStateBackup } from "./state-backup.js";
import { SqliteStateStore } from "./state-store.js";

it("refuses backup and restore overwrites, unexpected WAL, and a modified snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-science-backup-"));
  const source = join(directory, "source");
  const bundle = join(directory, "bundle");
  const target = join(directory, "target");
  await mkdir(source);
  const store = new SqliteStateStore({ path: join(source, "state.sqlite") });
  try {
    await store.start();
    const manifest = await backupState(source, bundle);
    expect(await verifyStateBackup(bundle)).toEqual(manifest);
    const interrupted = join(directory, "interrupted");
    await mkdir(interrupted);
    await copyFile(join(bundle, "state.sqlite"), join(interrupted, "state.sqlite"));
    await copyFile(join(bundle, "manifest.json"), join(interrupted, "manifest.json.pending"));
    await expect(verifyStateBackup(interrupted)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(restoreStateBackup(interrupted, target)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(backupState(source, bundle)).rejects.toMatchObject({ code: "EEXIST" });
    await mkdir(target);
    await expect(restoreStateBackup(bundle, target)).rejects.toMatchObject({ code: "EEXIST" });
    const sidecar = join(bundle, "state.sqlite-wal");
    await writeFile(sidecar, "unexpected WAL");
    await expect(verifyStateBackup(bundle)).rejects.toThrow("Unexpected sidecar");
    await rm(sidecar);
    await writeFile(join(bundle, "state.sqlite"), "changed snapshot");
    await expect(verifyStateBackup(bundle)).rejects.toThrow("checksum mismatch");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32").each(["before-commit", "after-commit"])(
  "recovers the WAL after SIGKILL %s",
  async (point) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-science-wal-recovery-"));
    const path = join(directory, "state.sqlite");
    const store = new SqliteStateStore({ path, separateReader: true });
    try {
      await store.start();
      await store.run("INSERT INTO settings VALUES ('fixture', '{}', 1, 'initial')");
      await store.close();
      // A dedicated process supplies deterministic kill points inside SQLite's transaction.
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { DatabaseSync } from "node:sqlite";
         const db = new DatabaseSync(process.argv[1]);
         db.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
         db.exec("UPDATE settings SET revision = 2 WHERE key = 'fixture'");
         if (process.argv[2] === "after-commit") db.exec("COMMIT");
         process.send("ready");
         setInterval(() => {}, 60_000);`,
          path,
          point,
        ],
        { stdio: ["ignore", "ignore", "ignore", "ipc"] },
      );
      const exit = once(child, "exit");
      try {
        const [message] = await once(child, "message", { signal: AbortSignal.timeout(10_000) });
        expect(message).toBe("ready");
      } finally {
        child.kill("SIGKILL");
        await exit;
      }
      await store.start();
      expect(await store.get("SELECT revision FROM settings WHERE key = 'fixture'")).toEqual({
        revision: point === "after-commit" ? 2 : 1,
      });
      expect(await store.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
      expect(await store.all("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);
