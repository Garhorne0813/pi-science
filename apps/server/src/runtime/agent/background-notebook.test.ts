import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { registerExecutionRoutes } from "../../http/routes/execution-routes.js";
import { registerKernelExecutionRoutes } from "../../http/routes/kernel-execution-routes.js";
import { registerNotebookRoutes } from "../../http/routes/notebook-routes.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { ConversationEventHub } from "../events/conversation-event-hub.js";
import { ExecutionBudgetLedger } from "../executions/execution-budget.js";
import { ExecutionRepository } from "../executions/execution-repository.js";
import { NodeKernelManager } from "../kernel/node-kernel-manager.js";
import { NotebookService } from "../notebooks/notebook-service.js";
import { workerKernelGrant } from "../sandbox/kernel-authorization.js";
import type { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";
import { BackgroundNotebookRuns } from "./background-notebook.js";
import type { BackgroundExecutionOperation } from "./worker/background-bash-contract.js";

const token = "fixture-internal-token";

it
  .skipIf(process.platform === "win32" || process.env.PI_SCIENCE_SANDBOX_TEST !== "1")
  .each(["trusted-host", "required"])(
  "keeps a multi-cell Notebook run alive through detachment, cancellation and a revision conflict (%s)",
  async (mode) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-background-notebook-"));
    const cwd = join(root, "workspace");
    const home = join(root, "service");
    await Promise.all([mkdir(join(cwd, ".pi-science"), { recursive: true }), mkdir(home)]);
    vi.stubEnv("PI_SCIENCE_HOME", home);
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", mode);
    const store = new SqliteStateStore({ path: join(root, "state.sqlite") });
    const executions = new ExecutionRepository(store);
    const kernels = new NodeKernelManager();
    const notebookService = new NotebookService();
    const app = Fastify();
    const events = new ConversationEventHub();
    const publish = vi.spyOn(events, "publish").mockResolvedValue();
    let backendUrl: string;
    const runner = new BackgroundNotebookRuns(executions, events, () => backendUrl, token);
    try {
      const [python, prefix] = execFileSync(
        process.env.PI_SCIENCE_SANDBOX_PYTHON ?? "python3",
        ["-c", "import sys; print(sys.executable); print(sys.base_prefix)"],
        {
          encoding: "utf8",
        },
      )
        .trim()
        .split("\n") as [string, string];
      const environment = {
        ready: true,
        workspace: cwd,
        prefix,
        python,
        pip: join(prefix, "bin/pip"),
        npm: { local_prefix: cwd, global_prefix: cwd, cache: cwd },
        manager: "micromamba",
        revision_id: "test-revision",
        environment_id: "test-environment",
      };
      const binding = { ensure: async () => environment, binding: async () => environment };
      registerNotebookRoutes(app, notebookService, token);
      registerKernelExecutionRoutes(
        app,
        {
          host: "127.0.0.1",
          port: 0,
          corsOrigins: [],
          maxBodyBytes: 10_000_000,
          upstreamTimeoutMs: 10_000,
          nodeSessions: false,
          nodeSse: false,
          nodeFiles: false,
          nodePiManager: false,
          logLevel: "silent",
          internalToken: token,
        },
        binding as unknown as WorkspaceEnvironmentService,
        kernels,
        executions,
      );
      registerExecutionRoutes(app, undefined, executions, runner);
      await store.start();
      backendUrl = await app.listen({ host: "127.0.0.1", port: 0 });

      const cell = (id: string, code: string) => ({
        cell_type: "code",
        id,
        source: code,
        metadata: {},
        execution_count: null,
        outputs: [],
      });
      const notebook = (cells: ReturnType<typeof cell>[]) =>
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: { language_info: { name: "python" } },
          cells,
        });
      const session = "notebook-owner";
      const submit = async (path: string, id: string, cells: string[]) => {
        const operationId = `operation-${id}`;
        const budget = new ExecutionBudgetLedger(cwd, operationId);
        await budget.reserve("notebook", operationId, id);
        const grant = await workerKernelGrant({ cwd, sessionId: session }, operationId, token);
        const operation: Extract<BackgroundExecutionOperation, { action: "notebook_submit" }> = {
          action: "notebook_submit",
          operationId,
          invocationId: id,
          turnId: id,
          description: "Run Notebook",
          grant,
          params: { path, cell_ids: cells, timeout_seconds: 10 },
        };
        const signal = new AbortController();
        const result = await runner.submit(cwd, session, operation, signal.signal);
        signal.abort();
        const duplicate = await runner.submit(
          cwd,
          session,
          operation,
          new AbortController().signal,
        );
        expect(duplicate.execution_id).toBe(result.execution_id);
        return result.execution_id;
      };
      const waitForFile = async (name: string) => {
        await vi.waitFor(
          async () => expect(await readFile(join(cwd, name), "utf8")).toBe("ready"),
          { timeout: 5000 },
        );
      };
      const waitCell = (marker: string, gate: string) =>
        [
          "from pathlib import Path",
          "import time",
          `Path('${marker}').write_text('ready')`,
          `while not Path('${gate}').exists(): time.sleep(0.03)`,
          "value = 41",
        ].join("\n");
      const path = "demo.ipynb";
      await writeFile(
        join(cwd, path),
        notebook([
          cell("first", waitCell("entered", "release")),
          cell(
            "second",
            "print(value + 1)\nwith open('proof.csv', 'a') as out: out.write('once\\n')",
          ),
        ]),
      );
      const id = await submit(path, "two-cells", ["first", "second"]);
      try {
        await waitForFile("entered");
      } catch (error) {
        throw new Error(JSON.stringify(await executions.get(cwd, id)), { cause: error });
      }
      expect((await executions.get(cwd, id))?.status).toBe("running");
      await writeFile(join(cwd, "release"), "");
      await vi.waitFor(
        async () =>
          expect(await executions.get(cwd, id)).toMatchObject({
            status: "succeeded",
            result: {
              progress: { current: 2, total: 2 },
              stdout_preview: "42\n",
              cell_execution_ids: [expect.any(String), expect.any(String)],
            },
            files: {
              written: expect.arrayContaining([expect.objectContaining({ path: "proof.csv" })]),
            },
            artifacts: expect.arrayContaining([expect.objectContaining({ relation: "output" })]),
          }),
        { timeout: 5000 },
      );
      expect(await readFile(join(cwd, "proof.csv"), "utf8")).toBe("once\n");
      const persisted = JSON.parse(await readFile(join(cwd, path), "utf8"));
      expect(
        persisted.cells.map((entry: { execution_count: number }) => entry.execution_count),
      ).toEqual([1, 2]);
      expect(publish).toHaveBeenCalledWith(
        cwd,
        session,
        expect.objectContaining({ executionId: id }),
      );

      const conflictPath = "conflict.ipynb";
      await writeFile(
        join(cwd, conflictPath),
        notebook([
          cell("first", waitCell("conflict-entered", "conflict-release")),
          cell("second", "Path('unexpected').touch()"),
        ]),
      );
      const conflictId = await submit(conflictPath, "conflict", ["first", "second"]);
      await waitForFile("conflict-entered");
      const edit = notebook([cell("first", "print('edited')"), cell("second", "print('new')")]);
      await writeFile(join(cwd, conflictPath), edit);
      await writeFile(join(cwd, "conflict-release"), "");
      await vi.waitFor(
        async () =>
          expect(await executions.get(cwd, conflictId)).toMatchObject({
            status: "failed",
            result: {
              progress: { current: 1, total: 2 },
              error: expect.stringContaining("Notebook changed"),
            },
          }),
        { timeout: 5000 },
      );
      expect(await readFile(join(cwd, conflictPath), "utf8")).toBe(edit);
      await expect(readFile(join(cwd, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });

      const cancelPath = "cancel.ipynb";
      await writeFile(
        join(cwd, cancelPath),
        notebook([cell("first", waitCell("cancel-entered", "never-release"))]),
      );
      const cancelId = await submit(cancelPath, "cancel", ["first"]);
      await waitForFile("cancel-entered");
      const cancel = await app.inject({
        method: "POST",
        url: `/api/executions/${cancelId}/cancel?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(cancel.json()).toMatchObject({ execution_id: cancelId, status: "cancelled" });
      await runner.cancelOwner(cwd, session);

      const stale = await executions.start(cwd, {
        kind: "tool",
        surface: "pi",
        producer: "background-notebook",
        request: { tool: "notebook_run", background: true },
        runtime: { owner_pid: 2147483647 },
      });
      await runner.recover();
      expect(await executions.get(cwd, stale.execution_id)).toMatchObject({
        status: "interrupted",
      });
    } finally {
      await runner.shutdown();
      await kernels.shutdownAll();
      await app.close();
      await notebookService.shutdown();
      await store.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
