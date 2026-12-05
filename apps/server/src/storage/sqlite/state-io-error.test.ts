import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Write } from "@earendil-works/pi-agent-core";
import type { CoreCommand } from "./core-session-command.js";
import { SqliteStateStore } from "./state-store.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";

const roots: string[] = [];
const stores: SqliteStateStore[] = [];

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== "linux")("SQLite native I/O failures", () => {
  it("treats a commit-sync I/O error as an unknown outcome and reconciles it by request ID", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-io-error-")));
    roots.push(root);
    const cwd = join(root, "workspace");
    await mkdir(cwd);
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
    const sessionId = "io-session";
    const baselineRequestId = "11111111-1111-4111-8111-111111111111";
    const uncertainRequestId = "22222222-2222-4222-8222-222222222222";

    const childScript = `
        import { existsSync, writeSync } from "node:fs";
        import { setTimeout as delay } from "node:timers/promises";
        import { SqliteStateStore } from ${JSON.stringify(new URL("./state-store.ts", import.meta.url).href)};
        import { workspaceIdentity } from ${JSON.stringify(new URL("../../support/workspace-identity.ts", import.meta.url).href)};
        const [path, cwd, trigger, sessionId, baselineRequestId, uncertainRequestId, phase] =
          process.argv.slice(1);
        const store = new SqliteStateStore({ path });
        await store.start();
        const workspace = workspaceIdentity(cwd);
        const baseline = {
          action: "commit",
          sessionId,
          requestId: baselineRequestId,
          writes: [{ kind: "list", op: "append", namespace: "fixture", key: "items", value: "committed" }],
        };
        const uncertain = {
          ...baseline,
          requestId: uncertainRequestId,
          writes: [{ kind: "list", op: "append", namespace: "fixture", key: "items", value: "uncertain" }],
        };
        let command = uncertain;
        if (phase === "initial") {
          await store.core(workspace, {
            action: "create",
            sessionId,
            ownership: { purpose: "conversation" },
          });
          await store.core(workspace, baseline);
          writeSync(1, "ready\\n");
          while (!existsSync(trigger)) await delay(5);
        } else {
          const receipts = await store.all("SELECT request_id FROM core_commits WHERE workspace_path = ? AND session_id = ?", [workspace, sessionId]);
          if (!receipts.some(row => row.request_id === baselineRequestId))
            throw new Error("Acknowledged baseline receipt is missing");
          // If the uncertain receipt did not survive, still exercise a replay
          // of a known visible receipt under the armed fault.
          if (!receipts.some(row => row.request_id === uncertainRequestId)) command = baseline;
        }
        let result;
        try {
          await store.core(workspace, command);
          result = { ok: true };
        } catch (error) {
          result = { ok: false, code: error?.code, message: error?.message };
        }
        writeSync(1, "result:" + JSON.stringify(result) + "\\n");
        process.exit(0);
      `;
    const runChild = async (phase: "initial" | "recovery") => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          childScript,
          databasePath,
          cwd,
          trigger,
          sessionId,
          baselineRequestId,
          uncertainRequestId,
          phase,
        ],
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
        if (phase === "initial") {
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
        }
        const [code] = (await exit) as [number | null, NodeJS.Signals | null];
        expect(code, `child failed\nstdout:\n${stdout}\nstderr:\n${stderr}`).toBe(0);
        const line = stdout.split("\n").find((entry) => entry.startsWith("result:"));
        expect(line, stdout).toBeDefined();
        expect(JSON.parse(line!.slice("result:".length)), phase).toMatchObject({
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
    };
    await runChild("initial");
    await runChild("recovery");
    await unlink(trigger);

    const store = new SqliteStateStore({ path: databasePath, separateReader: true });
    stores.push(store);
    await store.start();
    const workspace = workspaceIdentity(cwd);
    const values = async () =>
      (
        await store.all<{ payload_json: string }>(
          `SELECT payload_json FROM core_list_elements
              WHERE workspace_path = ? AND session_id = ?
                AND namespace = 'fixture' AND key = 'items' ORDER BY seq`,
          [workspace, sessionId],
        )
      ).map((row) => JSON.parse(row.payload_json) as string);

    // A deterministic precommit rejection is covered by the Core commit
    // rollback test in sqlite-core-session-repo.test.ts. A sync failure after
    // the WAL commit frame is ambiguous: the uncertain write may be visible.
    expect((await values()).filter((value) => value === "committed")).toHaveLength(1);
    const uncertainBefore = (await values()).filter((value) => value === "uncertain").length;
    expect([0, 1]).toContain(uncertainBefore);
    expect(await store.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(await store.all("PRAGMA foreign_key_check")).toEqual([]);

    const writes: Write[] = [
      { kind: "list", op: "append", namespace: "fixture", key: "items", value: "uncertain" },
    ];
    const commit: CoreCommand = {
      action: "commit",
      sessionId,
      requestId: uncertainRequestId,
      writes,
    };
    const first = await store.core<unknown>(workspace, commit);
    expect((await values()).filter((value) => value === "uncertain")).toHaveLength(1);
    const second = await store.core<unknown>(workspace, commit);
    expect(second).toEqual(first);
    expect((await values()).filter((value) => value === "uncertain")).toHaveLength(1);
    expect(
      await store.get(
        `SELECT count(*) AS count FROM core_commits
            WHERE workspace_path = ? AND session_id = ? AND request_id = ?`,
        [workspace, sessionId, uncertainRequestId],
      ),
    ).toEqual({ count: 1 });
    expect(await store.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(await store.all("PRAGMA foreign_key_check")).toEqual([]);
  }, 60_000);
});
