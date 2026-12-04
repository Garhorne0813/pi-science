import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readFile, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { loadMigrations } from "./migrations.js";

const databaseName = "state.sqlite";
const manifestName = "manifest.json";
const manifestSchema = z
  .object({
    format: z.literal(1),
    createdAt: z.iso.datetime(),
    schemaVersion: z.number().int().positive(),
    bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

type BackupManifest = z.infer<typeof manifestSchema>;

async function requireFile(path: string): Promise<number> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("Expected a regular file");
  return info.size;
}

async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest("hex");
}

async function syncFile(path: string): Promise<void> {
  const file = await open(path, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  // Node cannot open directory handles suitable for fsync on Windows.
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") throw error;
  } finally {
    await directory.close();
  }
}

async function checkSnapshot(path: string): Promise<number> {
  const migrations = await loadMigrations();
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000 });
  try {
    const mode = db.prepare("PRAGMA journal_mode").get();
    if (mode?.journal_mode !== "delete") throw new Error("Expected a standalone SQLite snapshot");
    const rows = db
      .prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version")
      .all();
    if (
      rows.length !== migrations.length ||
      !migrations.every(
        (migration, index) =>
          rows[index]?.version === migration.version &&
          rows[index]?.name === migration.name &&
          rows[index]?.checksum === migration.checksum,
      )
    )
      throw new Error("Backup schema does not match this application revision");
    const integrity = db.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
      throw new Error("SQLite backup failed integrity_check");
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw new Error("SQLite backup failed foreign_key_check");
    return migrations.at(-1)!.version;
  } finally {
    db.close();
  }
}

/** The source handle can only read. The SQLite backup API includes committed WAL data. */
export async function backupState(sourceHome: string, bundle: string): Promise<BackupManifest> {
  const sourcePath = join(sourceHome, databaseName);
  await requireFile(sourcePath);
  await mkdir(bundle, { mode: 0o700 });
  const snapshot = join(bundle, databaseName);
  const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5_000 });
  try {
    await sqliteBackup(source, snapshot);
  } finally {
    source.close();
  }
  // Only the newly created backup is writable here. Normalize it to a standalone file.
  const copy = new DatabaseSync(snapshot);
  try {
    if (copy.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete")
      throw new Error("Could not finalize standalone SQLite snapshot");
  } finally {
    copy.close();
  }
  await chmod(snapshot, 0o600);
  const manifest = {
    format: 1 as const,
    createdAt: new Date().toISOString(),
    schemaVersion: await checkSnapshot(snapshot),
    bytes: await requireFile(snapshot),
    sha256: await digest(snapshot),
  };
  await syncFile(snapshot);
  await syncDirectory(bundle);
  const pendingManifest = join(bundle, "manifest.json.pending");
  const metadata = await open(pendingManifest, "wx", 0o600);
  try {
    await metadata.writeFile(JSON.stringify(manifest, null, 2) + "\n");
    await metadata.sync();
  } finally {
    await metadata.close();
  }
  await rename(pendingManifest, join(bundle, manifestName));
  await syncDirectory(bundle);
  await syncDirectory(dirname(bundle));
  return manifest;
}

async function verifySnapshot(path: string, manifest: BackupManifest): Promise<void> {
  if ((await requireFile(path)) !== manifest.bytes || (await digest(path)) !== manifest.sha256)
    throw new Error("SQLite backup checksum mismatch");
  if ((await checkSnapshot(path)) !== manifest.schemaVersion)
    throw new Error("SQLite backup manifest schema version mismatch");
}

export async function verifyStateBackup(bundle: string): Promise<BackupManifest> {
  const metadata = join(bundle, manifestName);
  if ((await requireFile(metadata)) > 4096) throw new Error("Invalid SQLite backup manifest size");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(metadata, "utf8")));
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = await lstat(join(bundle, databaseName + suffix)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (sidecar) throw new Error("Unexpected sidecar in SQLite backup bundle");
  }
  await verifySnapshot(join(bundle, databaseName), manifest);
  return manifest;
}

export async function restoreStateBackup(
  bundle: string,
  targetHome: string,
): Promise<BackupManifest> {
  const manifest = await verifyStateBackup(bundle);
  // Reserving a new directory keeps an existing application home untouched.
  await mkdir(targetHome, { mode: 0o700 });
  const pending = join(targetHome, "state.sqlite.restore");
  try {
    await copyFile(join(bundle, databaseName), pending, constants.COPYFILE_EXCL);
    await chmod(pending, 0o600);
    await verifySnapshot(pending, manifest);
    await syncFile(pending);
    await rename(pending, join(targetHome, databaseName));
    await syncDirectory(targetHome);
    await syncDirectory(dirname(targetHome));
    return manifest;
  } catch (error) {
    await rm(pending, { force: true });
    await rmdir(targetHome).catch(() => undefined);
    throw error;
  }
}
