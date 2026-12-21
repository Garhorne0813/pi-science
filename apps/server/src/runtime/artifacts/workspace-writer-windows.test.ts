import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { windowsWorkspaceWriter, windowsWriterMayBeAlive } from "./windows-workspace-writer.js";

it.skipIf(process.platform !== "win32")(
  "contains a Windows job before launch and through coordinator loss",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-writer-test-"));
    const release = join(root, "release");
    const leaked = join(root, "leaked");
    const ready = join(root, "writer-pid");
    const id = randomUUID();

    const descendant = `
    const fs = require("node:fs");
    fs.writeFileSync(process.argv[1], String(process.pid));
    setInterval(() => {
      if (fs.existsSync(process.argv[2])) fs.writeFileSync(process.argv[3], "uncontained");
    }, 30);
  `;
    const launchDescendant = `
    const child = require("node:child_process").spawn(process.execPath, ${JSON.stringify([
      "-e",
      descendant,
      ready,
      release,
      leaked,
    ])}, { detached: true, stdio: "ignore" });
    child.unref();
    setInterval(() => {}, 1000);
  `;
    const coordinator = spawn(
      process.execPath,
      [
        "-e",
        `
    require("node:child_process").spawn(${JSON.stringify(windowsWorkspaceWriter)}, [
      "--run", String(process.pid), ${JSON.stringify(id)}, process.execPath, "-e", ${JSON.stringify(launchDescendant)}
    ], { stdio: "inherit", windowsHide: true });
    setInterval(() => {}, 1000);
  `,
      ],
      { stdio: "ignore", windowsHide: true },
    );
    const exited = once(coordinator, "exit");
    let writerPid = 0;
    try {
      await vi.waitFor(
        async () => {
          writerPid = Number(await readFile(ready, "utf8"));
          expect(writerPid).toBeGreaterThan(1);
          expect(windowsWriterMayBeAlive(id)).toBe(true);
        },
        { timeout: 5_000 },
      );
      coordinator.kill("SIGKILL");
      await exited;
      await vi.waitFor(
        () => {
          expect(windowsWriterMayBeAlive(id)).toBe(false);
          expect(() => process.kill(writerPid, 0)).toThrow();
        },
        { timeout: 5_000 },
      );

      const preflight = spawn(
        windowsWorkspaceWriter,
        [
          "--run",
          String(coordinator.pid),
          randomUUID(),
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(leaked)}, "uncontained")`,
        ],
        { stdio: "ignore", windowsHide: true },
      );
      expect((await once(preflight, "exit"))[0]).toBe(125);
      await writeFile(release, "");
      await expect(readFile(leaked)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (coordinator.exitCode === null && coordinator.signalCode === null) coordinator.kill();
      await exited;
      if (writerPid) {
        try {
          process.kill(writerPid);
        } catch {
          /* already retired */
        }
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

it.skipIf(process.platform !== "win32")(
  "measures the Windows launcher overhead without changing the command deadline",
  () => {
    const command = [process.execPath, "-e", "process.stdout.write('ok')"];
    const start = performance.now();
    expect(execFileSync(command[0]!, command.slice(1), { timeout: 5_000 }).toString()).toBe("ok");
    const baseline = performance.now() - start;
    const guarded = performance.now();
    expect(
      execFileSync(
        windowsWorkspaceWriter,
        ["--run", String(process.pid), randomUUID(), ...command],
        { timeout: 5_000 },
      ).toString(),
    ).toBe("ok");
    console.info(
      `Windows writer startup: direct ${Math.round(baseline)}ms, contained ${Math.round(performance.now() - guarded)}ms`,
    );
  },
);
