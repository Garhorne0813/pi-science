import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
});
