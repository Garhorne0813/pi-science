import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withFileWriteLock } from "../../storage/persistence.js";
import { beginWorkspaceExecution } from "../artifacts/workspace-execution-capture.js";
import { ProcessSupervisor } from "./job-process-supervisor.js";

describe("process supervisor", () => {
  it("passes workload arguments literally and captures output", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "workspace job 'quoted'-"));
    const activity = await beginWorkspaceExecution(cwd, undefined, process.platform === "win32");
    const supervisor = new ProcessSupervisor();
    const text = "two words & one 'quote' $HOME";
    try {
      const spawned = supervisor.spawn(
        "output-job",
        [
          process.execPath,
          "-e",
          "process.stdout.write(process.argv[1]); process.stderr.write('err')",
          text,
        ],
        activity.handle,
        cwd,
        { ...process.env },
        5_000,
      );

      expect(await spawned.result).toMatchObject({
        code: 0,
        stdout: text,
        stderr: "err",
        timed_out: false,
        stdout_truncated: false,
        stderr_truncated: false,
      });
    } finally {
      supervisor.forget("output-job");
      await activity.close();
      await rm(cwd, { recursive: true, force: true });
    }
  }, 10_000);

  it("terminates a process that exceeds its deadline", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "workspace-job-timeout-"));
    const activity = await beginWorkspaceExecution(cwd, undefined, process.platform === "win32");
    const supervisor = new ProcessSupervisor();
    try {
      const spawned = supervisor.spawn(
        "timeout-job",
        [process.execPath, "-e", "setTimeout(() => {}, 30000)"],
        activity.handle,
        cwd,
        { ...process.env },
        50,
      );

      expect((await spawned.result).timed_out).toBe(true);
    } finally {
      supervisor.forget("timeout-job");
      await activity.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "drains writer registration after cancelling the launcher",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "workspace-job-cancel-"));
      const activity = await beginWorkspaceExecution(cwd);
      const supervisor = new ProcessSupervisor();
      try {
        const spawned = await withFileWriteLock(activity.handle.path, async () => {
          const processHandle = supervisor.spawn(
            "cancel-job",
            [process.execPath, "-e", "console.log('started')"],
            activity.handle,
            cwd,
            { ...process.env },
            5_000,
          );
          let settled = false;
          void processHandle.result.then(() => {
            settled = true;
          });
          const closed = once(processHandle.child, "close");
          supervisor.terminate("cancel-job");
          await closed;
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(settled).toBe(false);
          return processHandle;
        });
        expect(await spawned.result).toMatchObject({ code: null, stdout: "", timed_out: false });
      } finally {
        supervisor.forget("cancel-job");
        await activity.close();
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
});
