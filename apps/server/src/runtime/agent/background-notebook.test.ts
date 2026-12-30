import { resolveArtifactContent } from "../artifacts/artifact-content-store.js";
import { workspaceFile } from "../../storage/persistence.js";
import { BACKGROUND_CONTEXT, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { registerExecutionRoutes } from "../../http/routes/execution-routes.js";
import { registerKernelExecutionRoutes } from "../../http/routes/kernel-execution-routes.js";
import { registerNotebookRoutes } from "../../http/routes/notebook-routes.js";
import { JobRepository } from "../../storage/sqlite/repositories/job-repository.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { ConversationEventHub } from "../events/conversation-event-hub.js";
import { ExecutionBudgetLedger } from "../executions/execution-budget.js";
import { ExecutionRepository } from "../executions/execution-repository.js";
import { JobCoordinator } from "../jobs/job-coordinator.js";
import { NodeKernelManager } from "../kernel/node-kernel-manager.js";
import { NotebookService } from "../notebooks/notebook-service.js";
import { workspacePolicy } from "../sandbox/policy.js";
import { skillResourcePolicy } from "../sandbox/skill-resources.js";
import { workerKernelGrant } from "../sandbox/kernel-authorization.js";
import type { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";
import { backgroundBashHandler } from "./background-bash.js";
import { BackgroundNotebookRuns } from "./background-notebook.js";
import { sandboxBashTool } from "./worker/sandbox-bash.js";
import { notebookHarnessTools } from "./worker/notebook-tools.js";
import {
  backgroundExecutionResponseSchema,
  type BackgroundExecutionOperation,
} from "./worker/background-bash-contract.js";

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
    const abort = new AbortController();
    const context = { ...BACKGROUND_CONTEXT, abortSignal: abort.signal };
    const pending: Promise<unknown>[] = [];
    const track = (operation: Promise<unknown>) => {
      pending.push(operation);
      void operation.catch(() => undefined);
    };
    const fixtureWait = { timeout: 15_000 };
    const events = new ConversationEventHub();
    const publish = vi.spyOn(events, "publish").mockResolvedValue();
    let backendUrl: string;
    let workerPresent = true;
    const runner = new BackgroundNotebookRuns(
      executions,
      events,
      () => backendUrl,
      token,
      (cwd, owner) => kernels.shutdownOwner(cwd, owner),
      () => workerPresent,
    );
    const jobs = new JobCoordinator(new JobRepository(store), {
      resolveExecutionEnvironment: async () => ({ variables: { PATH: "/usr/bin:/bin" } }),
    });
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
      const binding = {
        resolveExecutionEnvironment: async () => ({ status: environment }),
        binding: async () => environment,
      };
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
      vi.stubEnv("PI_SCIENCE_BACKEND_URL", backendUrl);
      vi.stubEnv("PI_SCIENCE_INTERNAL_TOKEN", token);
      const env = new NodeExecutionEnv({ cwd });
      const syncTool = notebookHarnessTools(cwd, session).find(
        ({ name }) => name === "notebook_run",
      )!;
      const runSync = (path: string, id: string) => {
        const run = syncTool.execute(
          id,
          { path, cell_ids: [id], timeout_seconds: 45 },
          () => undefined,
          { env },
          {
            operationId: id,
            invocationId: id,
            turnId: id,
            getMemo: async () => undefined,
            setMemo: async () => {},
          },
          context,
        );
        track(run);
        return run;
      };
      const submit = async (
        path: string,
        id: string,
        cells: string[],
        opts?: { clean_kernel?: boolean; waitSeconds?: number; result_artifact?: string },
      ) => {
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
          waitSeconds: opts?.waitSeconds,
          params: {
            path,
            cell_ids: cells,
            timeout_seconds: 45,
            clean_kernel: opts?.clean_kernel,
            result_artifact: opts?.result_artifact,
          },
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
          fixtureWait,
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
      // B must finish while A is blocked, even with clean_kernel enabled.
      await writeFile(join(cwd, "other.ipynb"), notebook([cell("other", "value = 99")]));
      const other = await submit("other.ipynb", "other", ["other"], { clean_kernel: true });
      await vi.waitFor(
        async () => expect(await executions.get(cwd, other)).toMatchObject({ status: "succeeded" }),
        fixtureWait,
      );
      workerPresent = false;
      await runner.retireIdleOwner(cwd, session);
      expect(runner.hasOwner(cwd, session)).toBe(true);
      expect(kernels.hasOwner(cwd, session)).toBe(true);
      await writeFile(join(cwd, "release"), "");
      await vi.waitFor(
        async () =>
          expect(await executions.get(cwd, id)).toMatchObject({
            status: "succeeded",
            result: {
              progress: { current: 2, total: 2 },
              stdout_preview: "42\n",
              workspace_changes_observed: expect.arrayContaining(["proof.csv"]),
              cell_execution_ids: [expect.any(String), expect.any(String)],
            },
            files: { written: [] },
            artifacts: [],
          }),
        fixtureWait,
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

      await vi.waitFor(() => expect(kernels.hasOwner(cwd, session)).toBe(false), fixtureWait);
      workerPresent = true;

      // The cell has returned and its request is closed, but its thread can
      // still change the workspace while a later read-only Bash command runs.
      const idlePath = "idle-writer.ipynb";
      await writeFile(
        join(cwd, idlePath),
        notebook([
          cell(
            "spawn-writer",
            [
              "from pathlib import Path",
              "from threading import Thread",
              "import time",
              "def write_later():",
              "    while not Path('idle-release').exists(): time.sleep(0.03)",
              "    Path('idle-result.csv').write_text('result')",
              "Thread(target=write_later, daemon=True).start()",
            ].join("\n"),
          ),
        ]),
      );
      expect((await runSync(idlePath, "spawn-writer")).content[0]).toMatchObject({
        text: expect.stringContaining("succeeded"),
      });
      const onRead = vi.fn();
      const readonly = sandboxBashTool(
        { cwd, sessionId: session },
        {},
        async () => [],
        async () => executions,
      ).execute(
        "idle-reader",
        {
          command:
            "printf 'reading\\n'; while [[ ! -s idle-result.csv ]]; do sleep .05; done; cat idle-result.csv",
          description: "Read the notebook's result",
          timeout: 45,
        },
        (update) => onRead(update.content),
        { env },
        {
          operationId: "idle-reader",
          invocationId: "idle-reader",
          turnId: "idle-reader",
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        context,
      );
      track(readonly);
      await vi.waitFor(
        () =>
          expect(onRead).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining("reading") }),
            ]),
          ),
        fixtureWait,
      );
      await writeFile(join(cwd, "idle-release"), "");
      const read = await readonly;
      expect(read.details).toMatchObject({
        artifact_refs: [],
        workspace_changes_observed: expect.arrayContaining(["idle-result.csv"]),
      });
      const readId = (read.details as { execution_id: string }).execution_id;
      expect(await executions.get(cwd, readId)).toMatchObject({
        artifacts: [],
        files: { written: [] },
      });
      await kernels.shutdownOwner(cwd, session);

      const explicitPath = "explicit-result.ipynb";
      await writeFile(
        join(cwd, explicitPath),
        notebook([cell("seed", "sample = 41"), cell("measure", "sample + 1")]),
      );
      const explicit = await syncTool.execute(
        "measure-two-cells",
        { path: explicitPath, cell_ids: ["seed", "measure"], result_artifact: "cell-result.txt" },
        () => undefined,
        { env },
        {
          operationId: "measure-two-cells",
          invocationId: "measure-two-cells",
          turnId: "measure-two-cells",
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        BACKGROUND_CONTEXT,
      );
      expect(explicit.content[0]).toMatchObject({ text: expect.stringContaining("Ran 2/2") });
      expect(explicit.content[0]).toMatchObject({ text: expect.stringContaining("artifact_refs") });
      const cellRecord = (await executions.list(cwd)).find(
        (record) => record.request.cell_id === "measure",
      )!;
      expect(cellRecord.artifacts).toHaveLength(1);
      const explicitBash = await sandboxBashTool(
        { cwd, sessionId: session },
        {},
        async () => [],
        async () => executions,
      ).execute(
        "explicit-bash",
        { command: "printf 'sample,value\\nA,42\\n'", output_artifact: "result.csv" },
        () => undefined,
        { env },
        {
          operationId: "explicit-bash",
          invocationId: "explicit-bash",
          turnId: "explicit-bash",
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        BACKGROUND_CONTEXT,
      );
      expect(kernels.hasOwner(cwd, session)).toBe(true);
      const bashRecord = await executions.get(
        cwd,
        (explicitBash.details as { execution_id: string }).execution_id,
      );
      expect(bashRecord?.artifacts).toHaveLength(1);
      const manifests = (await readFile(workspaceFile(cwd, "artifacts.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row) as { path: string; sha256: string; artifact_id: string });
      for (const [record, expected] of [
        [cellRecord, "42"],
        [bashRecord!, "sample,value\nA,42\n"],
      ] as const) {
        const manifest = manifests.find(
          ({ artifact_id }) => artifact_id === record.artifacts[0]!.artifact_id,
        )!;
        const frozen = await resolveArtifactContent(cwd, manifest);
        try {
          expect(await frozen.handle.readFile("utf8")).toBe(expected);
        } finally {
          await frozen.handle.close();
        }
        expect(record.files.written).toEqual([]);
      }

      const mixedPath = "mixed.ipynb";
      await writeFile(
        join(cwd, mixedPath),
        notebook([
          cell("initialize", "value = 41"),
          cell(
            "increment",
            "from pathlib import Path\nimport time\nPath('mixed-entered').write_text('ready')\nwhile not Path('mixed-release').exists(): time.sleep(0.03)\nvalue += 1",
          ),
          cell("report", "print(value)"),
        ]),
      );
      expect((await runSync(mixedPath, "initialize")).content[0]).toMatchObject({
        text: expect.stringContaining("succeeded"),
      });
      const increment = await submit(mixedPath, "increment", ["increment"]);
      await waitForFile("mixed-entered");
      const report = runSync(mixedPath, "report");
      await writeFile(join(cwd, "mixed-release"), "");
      expect((await report).content[0]).toMatchObject({
        text: expect.stringContaining("stdout:\n42"),
      });
      await vi.waitFor(
        async () =>
          expect(await executions.get(cwd, increment)).toMatchObject({ status: "succeeded" }),
        fixtureWait,
      );

      const observerPath = "observer.ipynb";
      await writeFile(
        join(cwd, observerPath),
        notebook([cell("first", waitCell("observer-entered", "observer-release"))]),
      );
      const observer = await submit(observerPath, "observe-bash", ["first"]);
      await waitForFile("observer-entered");
      workerPresent = false;
      await runner.retireIdleOwner(cwd, session);
      // A replacement worker opens the conversation before its run settles.
      workerPresent = true;
      const bashOperation = "bash-writer";
      await new ExecutionBudgetLedger(cwd, bashOperation).configure({});
      const policy = await skillResourcePolicy(
        await workspacePolicy(cwd, undefined, "analysis", session),
        [],
      );
      const bash = backgroundBashHandler(jobs, executions, events, runner);
      const signal = new AbortController().signal;
      const missingResultPath = "missing-result.ipynb";
      await writeFile(join(cwd, missingResultPath), notebook([cell("no-value", "print('ran')")]));
      const missingResult = await submit(missingResultPath, "missing-result", ["no-value"], {
        result_artifact: "missing.txt",
      });
      const publishErrors = [
        { path: "missing.txt", error: expect.stringContaining("The cell did not return a value") },
      ];
      await vi.waitFor(async () => {
        expect(await executions.get(cwd, missingResult)).toMatchObject({
          status: "succeeded",
          result: { artifact_publish_errors: publishErrors },
          artifacts: [],
        });
      }, fixtureWait);
      const statusResult = await bash(
        cwd,
        session,
        {
          action: "execution_status",
          executionId: missingResult,
        },
        signal,
      );
      expect(backgroundExecutionResponseSchema.parse(statusResult)).toMatchObject({
        status: "succeeded",
        artifact_refs: [],
        artifact_publish_errors: publishErrors,
      });
      const continuation = await bash(
        cwd,
        session,
        {
          action: "execution_wait_for_run",
          operationId: "operation-missing-result",
          seen: [],
        },
        signal,
      );
      expect(backgroundExecutionResponseSchema.parse(continuation)).toMatchObject([
        {
          execution_id: missingResult,
          status: "succeeded",
          artifact_publish_errors: publishErrors,
        },
      ]);

      // Use a different notebook so both readers span the managed Bash write.
      await writeFile(
        join(cwd, "sync-reader.ipynb"),
        notebook([
          cell(
            "read-only",
            "from pathlib import Path\nimport time\nwhile not Path('sync-release').exists(): time.sleep(0.03)\nprint('done')",
          ),
        ]),
      );
      const reader = runSync("sync-reader.ipynb", "read-only");
      let readerId = "";
      await vi.waitFor(async () => {
        const cell = (await executions.list(cwd)).find(
          (record) => record.request.cell_id === "read-only",
        );
        expect(cell?.status).toBe("running");
        readerId = cell!.execution_id;
      }, fixtureWait);
      const writer = await bash(
        cwd,
        session,
        {
          action: "bash_submit",
          command: "printf 'result\\n' > results.csv",
          description: "Write CSV",
          operationId: bashOperation,
          invocationId: "writer",
          turnId: "writer",
          policyId: policy.id,
          skillDirectories: [],
          timeout: 10,
        },
        signal,
      );
      if (Array.isArray(writer) || !("execution_id" in writer))
        throw new Error("Expected one Bash execution");
      await vi.waitFor(
        async () =>
          expect(
            await bash(
              cwd,
              session,
              {
                action: "execution_status",
                executionId: writer.execution_id,
              },
              signal,
            ),
          ).toMatchObject({
            status: "succeeded",
            workspace_changes_observed: expect.arrayContaining(["results.csv"]),
            artifact_refs: [],
          }),
        fixtureWait,
      );
      await writeFile(join(cwd, "sync-release"), "");
      expect((await reader).content[0]).toMatchObject({ text: expect.stringContaining("done") });
      expect(await executions.get(cwd, readerId)).toMatchObject({
        status: "succeeded",
        result: { workspace_changes_observed: expect.arrayContaining(["results.csv"]) },
        files: { written: [] },
        artifacts: [],
      });
      await writeFile(join(cwd, "observer-release"), "");
      await vi.waitFor(
        async () =>
          expect(await executions.get(cwd, observer)).toMatchObject({
            status: "succeeded",
            result: { workspace_changes_observed: expect.arrayContaining(["results.csv"]) },
            files: { written: [] },
            artifacts: [],
          }),
        fixtureWait,
      );
      expect(kernels.hasOwner(cwd, session)).toBe(true);

      await env.cleanup(BACKGROUND_CONTEXT);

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
        fixtureWait,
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

      await rm(join(cwd, "cancel-entered"));
      const attached = await submit(cancelPath, "attached", ["first"], { waitSeconds: 8 });
      await waitForFile("cancel-entered");
      await new ExecutionBudgetLedger(cwd, "operation-attached").cancelOperation();
      await vi.waitFor(
        async () =>
          expect(await executions.get(cwd, attached)).toMatchObject({ status: "cancelled" }),
        fixtureWait,
      );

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
      abort.abort();
      await Promise.allSettled(pending);
      await runner.shutdown();
      await jobs.shutdown();
      await kernels.shutdownAll();
      await app.close();
      await notebookService.shutdown();
      await store.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
  120_000,
);
