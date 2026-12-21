import { workspaceFile } from "../../storage/persistence.js";
import { BACKGROUND_CONTEXT, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { sandboxBashTool } from "./worker/sandbox-bash.js";
import type { InteractionBridge } from "./worker/interaction-bridge.js";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { JobRepository } from "../../storage/sqlite/repositories/job-repository.js";
import { ConversationEventHub } from "../events/conversation-event-hub.js";
import { ExecutionBudgetLedger } from "../executions/execution-budget.js";
import { ExecutionRepository } from "../executions/execution-repository.js";
import { JobCoordinator } from "../jobs/job-coordinator.js";
import { workspacePolicy } from "../sandbox/policy.js";
import { skillResourcePolicy } from "../sandbox/skill-resources.js";
import { backgroundBashHandler } from "./background-bash.js";
import { awaitBackgroundExecution } from "./worker/background-bash-tool.js";
import type {
  BackgroundExecutionResult,
  RequestBackgroundExecution,
} from "./worker/background-bash-contract.js";

const modes =
  process.env.PI_SCIENCE_SANDBOX_TEST === "1" ? ["trusted-host", "required"] : ["trusted-host"];
it.skipIf(process.platform === "win32").each(modes)(
  "detaches a real %s Bash job once, keeps live logs, and collects its output",
  async (mode) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "pi-background-bash-"));
    const cwd = join(root, "workspace");
    const home = join(root, "service");
    await Promise.all([mkdir(cwd), mkdir(home)]);
    vi.stubEnv("PI_SCIENCE_HOME", home);
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", mode);
    const store = new SqliteStateStore({ path: join(root, "state.sqlite") });
    const executions = new ExecutionRepository(store);
    const jobs = new JobCoordinator(
      { environment: async () => ({ PATH: "/usr/bin:/bin" }) },
      {},
      executions,
      new JobRepository(store),
    );
    const events = new ConversationEventHub();
    const publish = vi.spyOn(events, "publish").mockResolvedValue();
    const env = new NodeExecutionEnv({ cwd });
    try {
      await store.start();
      const sessionId = "owner-session";
      const operationId = "test-operation";
      await new ExecutionBudgetLedger(cwd, operationId).reserve("bash", operationId, "call");
      const policy = await skillResourcePolicy(
        await workspacePolicy(cwd, undefined, "analysis", sessionId),
        [],
      );
      const handler = backgroundBashHandler(jobs, executions, events);
      const signal = new AbortController().signal;
      const request: RequestBackgroundExecution = (operation, waitSignal) =>
        handler(cwd, sessionId, operation, waitSignal ?? signal);
      const submit = {
        action: "bash_submit" as const,
        command:
          "printf 'started\\n'; while [[ ! -e ready ]]; do sleep .05; done; printf 'once\\n' >> result.txt",
        description: "Generate a result",
        timeout: 15,
        operationId,
        invocationId: "call",
        toolCallId: "provider-call",
        turnId: "turn",
        policyId: policy.id,
        skillDirectories: [],
      };
      const confirm = vi.fn(async () => "once");
      const interactions = {
        withPermission: async (_key: string, action: () => Promise<boolean>) => action(),
        request: confirm,
      } as unknown as InteractionBridge;
      const bash = sandboxBashTool(
        { cwd, sessionId },
        {},
        async () => [],
        async () => executions,
        undefined,
        interactions,
        request,
      );
      const waiting = bash.execute(
        "provider-call",
        {
          command: submit.command,
          description: submit.description,
          timeout: submit.timeout,
          wait_seconds: 10,
        },
        () => undefined,
        { env },
        {
          operationId,
          invocationId: "call",
          turnId: "turn",
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        BACKGROUND_CONTEXT,
      );
      // Keep the process blocked so the tool can return only after detaching.
      let executionId = "";
      await vi.waitFor(async () => {
        const [record] = await executions.list(cwd, { session_id: sessionId, background: true });
        expect(record?.correlation.tool_call_id).toBe("provider-call");
        expect(record?.request.foreground_wait_until).toBeGreaterThan(Date.now());
        executionId = record!.execution_id;
      });
      expect(await executions.releaseForegroundWait(cwd, executionId)).toMatchObject({
        execution_id: executionId,
        request: { foreground_wait_until: 0 },
      });
      const reply = await waiting;
      const job = reply.details as BackgroundExecutionResult;
      expect(job).toMatchObject({ execution_id: executionId, foreground_wait_until: 0 });
      expect(["pending", "running"]).toContain(job.status);
      expect(confirm).toHaveBeenCalledOnce();
      expect(await request(submit)).toMatchObject({ execution_id: job.execution_id });
      const status = { action: "execution_status", executionId: job.execution_id } as const;
      await vi.waitFor(
        async () => expect(await request(status)).toMatchObject({ stdout: "started\n" }),
        { timeout: 4000 },
      );
      await expect(handler(cwd, "other-session", status, signal)).rejects.toThrow("not found");
      expect(await request({ action: "execution_list" })).toEqual([
        expect.objectContaining({ execution_id: job.execution_id }),
      ]);

      expect(
        await request({ action: "execution_wait_for_run", operationId: "other-run", seen: [] }),
      ).toEqual([]);
      await new ExecutionBudgetLedger(cwd, "observer-operation").configure({});
      const observer = await request({
        ...submit,
        operationId: "observer-operation",
        invocationId: "observer",
        command: "printf 'observing\\n'; while [[ ! -e observer-release ]]; do sleep .05; done",
      });
      if (Array.isArray(observer)) throw new Error("Expected one Bash execution");
      const observerStatus = { ...status, executionId: observer.execution_id };
      await vi.waitFor(
        async () => expect(await request(observerStatus)).toMatchObject({ stdout: "observing\n" }),
        { timeout: 4000 },
      );
      await new ExecutionBudgetLedger(cwd, "observer-operation").cancelOperation();
      const liveSyncOutput = vi.fn();
      const syncObserver = bash.execute(
        "sync-observer",
        {
          command: "printf 'sync-reader\\n'; while [[ ! -e sync-release ]]; do sleep .05; done",
          description: "Wait without writing",
          timeout: 10,
        },
        (snapshot) => liveSyncOutput(snapshot),
        { env },
        {
          operationId: "sync-observer",
          invocationId: "sync-observer",
          turnId: "turn",
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        BACKGROUND_CONTEXT,
      );
      await vi.waitFor(() =>
        expect(liveSyncOutput).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ text: expect.stringContaining("sync-reader") }),
            ]),
          }),
        ),
      );
      const continuation = request({ action: "execution_wait_for_run", operationId, seen: [] });
      await writeFile(join(cwd, "ready"), "");
      expect(await continuation).toEqual([
        expect.objectContaining({
          execution_id: job.execution_id,
          status: "succeeded",
          stdout: "started\n",
          workspace_changes_observed: expect.arrayContaining(["result.txt"]),
          artifact_refs: [],
        }),
      ]);
      expect(
        await request({
          action: "execution_wait_for_run",
          operationId,
          seen: [job.execution_id],
        }),
      ).toEqual([]);
      const completed = await awaitBackgroundExecution(request, job, 5, signal);
      expect(completed).toMatchObject({
        status: "succeeded",
        exit_code: 0,
        workspace_changes_observed: expect.arrayContaining(["result.txt"]),
        artifact_refs: [],
      });
      expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("once\n");
      expect((await executions.get(cwd, job.execution_id))?.files.written).toEqual([]);
      await writeFile(join(cwd, "sync-release"), "");
      const syncResult = await syncObserver;
      expect(syncResult.details).toMatchObject({
        workspace_changes_observed: expect.arrayContaining(["result.txt"]),
        artifact_refs: [],
      });
      const syncId = (syncResult.details as { execution_id: string }).execution_id;
      expect(await executions.get(cwd, syncId)).toMatchObject({
        files: { written: [] },
        artifacts: [],
      });
      await writeFile(join(cwd, "observer-release"), "");
      await vi.waitFor(async () =>
        expect(await request(observerStatus)).toMatchObject({
          status: "succeeded",
          workspace_changes_observed: expect.arrayContaining(["result.txt"]),
          artifact_refs: [],
        }),
      );
      expect((await executions.get(cwd, observer.execution_id))?.files.written).toEqual([]);
      expect(publish).toHaveBeenCalledWith(
        cwd,
        sessionId,
        expect.objectContaining({ executionId: job.execution_id, status: job.execution_id }),
      );

      const paths = Array.from(
        { length: 1000 },
        (_, index) => `results/${index}-${"界".repeat(80)}.csv`,
      );
      await executions.publishBackgroundJobUpdate(cwd, job.execution_id, paths);
      const preview = await request(status);
      if (Array.isArray(preview)) throw new Error("Expected one Bash execution");
      expect(preview).toMatchObject({
        workspace_changes_total: 1000,
        workspace_changes_truncated: true,
      });
      expect(
        Buffer.byteLength(JSON.stringify(preview.workspace_changes_observed)),
      ).toBeLessThanOrEqual(2048);
      const offset = preview.workspace_changes_next_offset!;
      expect(offset).toBeGreaterThan(0);
      const page = {
        action: "execution_observations",
        executionId: job.execution_id,
        offset,
      } as const;
      expect(await request(page)).toMatchObject({
        workspace_changes_observed: paths.slice(offset, offset + 16),
        workspace_changes_next_offset: offset + 16,
      });
      await expect(handler(cwd, "other-session", page, signal)).rejects.toThrow("not found");
      expect(
        (await executions.get(cwd, job.execution_id))?.result.workspace_changes_observed,
      ).toEqual(paths);

      const nextOperation = "cancel-operation";
      await new ExecutionBudgetLedger(cwd, nextOperation).configure({});
      const next = await request({
        ...submit,
        operationId: nextOperation,
        invocationId: "cancel",
        toolCallId: "cancel-call",
        command: "printf 'started\\n'; sleep 10",
      });
      if (Array.isArray(next)) throw new Error("Expected one Bash execution");
      await vi.waitFor(
        async () =>
          expect(await request({ ...status, executionId: next.execution_id })).toMatchObject({
            stdout: "started\n",
          }),
        { timeout: 4000 },
      );
      expect(
        await request({ action: "execution_cancel", executionId: next.execution_id }),
      ).toMatchObject({ status: "cancelled" });
      const attached = await request({
        ...submit,
        operationId: nextOperation,
        invocationId: "attached",
        command: "printf 'waiting\\n'; sleep 10",
        waitSeconds: 8,
      });
      if (Array.isArray(attached)) throw new Error("Expected one Bash execution");
      const attachedStatus = { ...status, executionId: attached.execution_id };
      await vi.waitFor(async () =>
        expect(await request(attachedStatus)).toMatchObject({ stdout: "waiting\n" }),
      );
      // SessionRuntime.abort cancels the operation ledger.
      await new ExecutionBudgetLedger(cwd, nextOperation).cancelOperation();
      await vi.waitFor(async () =>
        expect(await request(attachedStatus)).toMatchObject({ status: "cancelled" }),
      );
      await vi.waitFor(() => expect(jobs.hasConversationBash(cwd, sessionId)).toBe(false));

      const saved = await bash.execute(
        "standalone",
        { command: "printf 'original' > scientific.csv", description: "Save scientific result" },
        () => undefined,
        { env },
        {
          operationId: "standalone",
          invocationId: "standalone",
          turnId: "turn",
          getMemo: async () => undefined,
          setMemo: async () => {},
        },
        BACKGROUND_CONTEXT,
      );
      const savedId = (saved.details as { execution_id: string }).execution_id;
      const savedRecord = await executions.get(cwd, savedId);
      expect(savedRecord?.artifacts).toHaveLength(1);
      const [evidence] = savedRecord!.files.written;
      expect(evidence).toMatchObject({
        path: "scientific.csv",
        artifact_id: savedRecord!.artifacts[0]!.artifact_id,
      });
      await writeFile(join(cwd, "scientific.csv"), "overwritten");
      expect(
        await readFile(workspaceFile(cwd, `artifact-content/${evidence!.sha256}`), "utf8"),
      ).toBe("original");

      const verbose = "verbose notebook output ".repeat(1500);
      await Promise.all(
        Array.from({ length: 48 }, async (_, index) => {
          const execution = await executions.start(cwd, {
            kind: "tool",
            surface: "pi",
            producer: "background-notebook",
            correlation: { session_id: sessionId },
            request: { tool: "notebook_run", background: true, description: "测".repeat(80) },
          });
          await executions.finish(cwd, execution.execution_id, {
            producer: "background-notebook",
            status: "succeeded",
            result: {
              progress: { current: index + 1, total: index + 1 },
              stdout_preview: verbose,
              stderr_preview: verbose,
              output_preview: verbose,
            },
          });
        }),
      );
      const summaries = await request({ action: "execution_list" });
      if (!Array.isArray(summaries)) throw new Error("Expected an execution list");
      expect(summaries.length).toBeGreaterThan(1);
      expect(summaries.length).toBeLessThan(48);
      expect(Buffer.byteLength(JSON.stringify(summaries))).toBeLessThanOrEqual(8192);
      expect(summaries[0]).toMatchObject({ status: "succeeded", artifact_count: 0 });
      expect(summaries[0]).not.toHaveProperty("stdout");
      expect(summaries[0]).not.toHaveProperty("stderr");
      expect(summaries[0]).not.toHaveProperty("output");
      expect(
        await request({ action: "execution_status", executionId: summaries[0]!.execution_id }),
      ).toMatchObject({ stdout: verbose });
    } finally {
      await env.cleanup(BACKGROUND_CONTEXT);
      await jobs.shutdown();
      await store.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);
