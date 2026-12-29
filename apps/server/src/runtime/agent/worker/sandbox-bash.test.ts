import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { InMemorySqliteStateStore } from "../../../storage/sqlite/state-store.js";
import { ExecutionRepository, executionIdFor } from "../../executions/execution-repository.js";
import { Value } from "typebox/value";
import { sandboxBashTool } from "./sandbox-bash.js";

describe("Bash task descriptions", () => {
  const schema = sandboxBashTool({ cwd: process.cwd(), sessionId: "schema-test" }).parameters;

  it("accepts a concise task title alongside the executable command", () => {
    expect(Value.Check(schema, { description: "检查 Python 环境", command: "python3 -V" })).toBe(
      true,
    );
  });

  it("rejects missing, blank and overly long task titles before execution", () => {
    for (const description of [undefined, "", " \n\t", "x".repeat(81)]) {
      expect(Value.Check(schema, { command: "python3 -V", description })).toBe(false);
    }
    expect(Value.Check(schema, { description: "检查 Python 环境" })).toBe(false);
  });
});

afterEach(() => vi.unstubAllEnvs());

it.each(["succeeded", "failed"] as const)(
  "settles a %s Bash command once when output evidence capture fails",
  async (status) => {
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host");
    const root = await mkdtemp(join(tmpdir(), "pi-science-bash-evidence-"));
    const target = join(root, "workspace");
    const cwd = join(root, "alias");
    const store = new InMemorySqliteStateStore();
    const repository = new ExecutionRepository(store);
    const env = new NodeExecutionEnv({ cwd });
    try {
      await mkdir(target);
      await symlink(target, cwd, "junction");
      await store.start();
      const probe = vi
        .spyOn(repository, "hasOverlappingFileExecution")
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("Injected evidence query failure"));
      const bash = sandboxBashTool(
        { cwd, sessionId: "session" },
        undefined,
        undefined,
        async () => repository,
      );
      const run = (id: string, command: string) =>
        bash.execute(
          id,
          { command, description: "Run a Bash command" },
          () => {},
          { env },
          {
            operationId: id,
            invocationId: id,
            turnId: id,
            getMemo: async () => undefined,
            setMemo: async () => {},
          },
          BACKGROUND_CONTEXT,
        );
      const first = run("first", `echo once >> writes.txt; exit ${status === "succeeded" ? 0 : 7}`);
      if (status === "failed") await expect(first).rejects.toThrow();
      else await expect(first).resolves.toMatchObject({ details: { exit_code: 0 } });
      expect(probe).toHaveBeenCalledTimes(2);
      expect(await readFile(join(cwd, "writes.txt"), "utf8")).toBe("once\n");
      expect(
        await repository.get(cwd, executionIdFor("bash", "session", "first", "first")),
      ).toMatchObject({
        status,
        ended_at: expect.any(String),
        result: { artifact_capture_error: "Injected evidence query failure" },
      });
      await run("second", "echo clean > isolated.csv");
      expect(
        await repository.get(cwd, executionIdFor("bash", "session", "second", "second")),
      ).toMatchObject({
        status: "succeeded",
        result: expect.not.objectContaining({ artifact_capture_error: expect.any(String) }),
        files: { written: [expect.objectContaining({ path: "isolated.csv" })] },
        artifacts: [expect.objectContaining({ relation: "output" })],
      });
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT);
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);
