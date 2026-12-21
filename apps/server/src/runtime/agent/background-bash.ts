import { previewWorkspaceChanges } from "../executions/workspace-change-preview.js";
import { createHash } from "node:crypto";
import type { HandleBackgroundExecution } from "./agent-runtime-client.js";
import {
  backgroundExecutionProgressSchema,
  type BackgroundExecutionResult,
} from "./worker/background-bash-contract.js";
import type { ConversationEventHub } from "../events/conversation-event-hub.js";
import { ExecutionBudgetLedger } from "../executions/execution-budget.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";
import { withWorkspaceAdmission } from "../workspace/workspace-lifecycle.js";
import { isBackgroundNotebook, type BackgroundNotebookRuns } from "./background-notebook.js";
import { waitForRunExecutions } from "./background-execution-wait.js";
import type { JobCoordinator } from "../jobs/job-coordinator.js";

export function backgroundBashHandler(
  jobs: JobCoordinator,
  executions: ExecutionRepository,
  events: ConversationEventHub,
  notebooks?: BackgroundNotebookRuns,
  allowBash = true,
): HandleBackgroundExecution {
  return async (cwd, sessionId, operation, signal) => {
    signal.throwIfAborted();
    if (operation.action === "notebook_submit") {
      if (!notebooks) throw new Error("Background Notebook execution is unavailable");
      const record = await notebooks.submit(cwd, sessionId, operation, signal);
      return {
        execution_id: record.execution_id,
        status: record.status,
        description: operation.description,
      };
    }
    if (operation.action === "bash_submit") {
      if (!allowBash) throw new Error("Background Bash execution is unavailable");
      const { operationId, invocationId, turnId, description, timeout } = operation;
      const budget = await new ExecutionBudgetLedger(cwd, operationId, true).status();
      if (budget.cancelled || budget.deadline <= Date.now())
        throw new Error("Bash execution budget expired");
      const job = await withWorkspaceAdmission(cwd, () =>
        jobs.submit(
          cwd,
          {
            command: ["/bin/bash", "--noprofile", "--norc", "-c", operation.command],
            description,
            requirement: { timeout_seconds: timeout },
            idempotency_key: createHash("sha256")
              .update(JSON.stringify(["background-bash", sessionId, operationId, invocationId]))
              .digest("hex"),
            session_id: sessionId,
            operation_id: operationId,
            turn_id: turnId,
            tool_call_id: operation.toolCallId ?? invocationId,
          },
          undefined,
          {
            sessionId,
            operationId,
            policyId: operation.policyId,
            skillDirectories: operation.skillDirectories,
            deadline: budget.deadline,
            waitSeconds: operation.waitSeconds,
            signal,
            isForegroundWaiting: (id) => executions.isForegroundWaiting(cwd, id),
            async onComplete(record, observedPaths) {
              const executionId = record.execution_id!;
              await executions.publishBackgroundJobUpdate(cwd, executionId, observedPaths);
              await events.publish(cwd, sessionId, {
                type: "status.updated",
                status: executionId,
                turnId,
                executionId,
                exitCode: record.return_code,
                message: `${description} · ${record.status} (${executionId})`,
              });
            },
          },
        ),
      );
      await executions.publishBackgroundJobUpdate(cwd, job.execution_id!);
      return { execution_id: job.execution_id!, description, status: job.status };
    }

    const view = (
      record: Awaited<ReturnType<ExecutionRepository["get"]>>,
    ): BackgroundExecutionResult | null => {
      if (
        !record ||
        record.correlation.session_id !== sessionId ||
        !(
          isBackgroundNotebook(record) ||
          (record.kind === "job" && record.request.tool === "bash" && record.correlation.job_id)
        )
      )
        return null;
      return {
        execution_id: record.execution_id,
        status: record.status,
        foreground_wait_until:
          typeof record.request.foreground_wait_until === "number"
            ? record.request.foreground_wait_until
            : undefined,
        description:
          typeof record.request.description === "string" ? record.request.description : undefined,
        exit_code: record.result.exit_code,
        ...(isBackgroundNotebook(record)
          ? {
              stdout: record.result.stdout_preview,
              output: record.result.output_preview,
              stderr: [record.result.stderr_preview, record.result.error]
                .filter(Boolean)
                .join("\n"),
              progress: record.result.progress as BackgroundExecutionResult["progress"],
              cell_execution_ids: record.result
                .cell_execution_ids as BackgroundExecutionResult["cell_execution_ids"],
            }
          : {}),
        ...previewWorkspaceChanges(record.result.workspace_changes_observed),
        artifact_refs: record.artifacts
          .filter((artifact) => artifact.relation === "output")
          .map((artifact) => ({ ...artifact, relation: "output" as const })),
      };
    };
    if (operation.action === "execution_list") {
      const offset = operation.offset ?? 0;
      const { executions: records, total } = await executions.query(cwd, {
        session_id: sessionId,
        limit: 100,
        offset,
        background: true,
      });
      const page: {
        executions: BackgroundExecutionResult[];
        total: number;
        next_offset: number | null;
      } = { executions: [], total, next_offset: null };
      for (const record of records) {
        const { execution_id, status, request, result, artifacts } = record;
        const progress = backgroundExecutionProgressSchema.safeParse(result.progress);
        const summary: BackgroundExecutionResult = {
          execution_id,
          status,
          description:
            typeof request.description === "string" ? request.description.slice(0, 80) : undefined,
          progress: progress.success ? progress.data : undefined,
          artifact_count: artifacts.filter(({ relation }) => relation === "output").length,
          workspace_changes_total: Array.isArray(result.workspace_changes_observed)
            ? result.workspace_changes_observed.length
            : undefined,
        };
        page.executions.push(summary);
        const next = offset + page.executions.length;
        const cursor = page.next_offset;
        page.next_offset = next < total ? next : null;
        if (Buffer.byteLength(JSON.stringify(page)) > 8 * 1024) {
          page.executions.pop();
          page.next_offset = cursor;
          break;
        }
      }
      return page;
    }

    if (operation.action === "execution_wait_for_run") {
      const records = await waitForRunExecutions(
        executions,
        cwd,
        sessionId,
        operation.operationId,
        operation.seen,
        signal,
      );
      return (
        await Promise.all(
          records.map(async (record) => {
            const result = view(record);
            if (!result) return null;
            if (record.status === "pending" || record.status === "running") {
              const { execution_id, status, description, progress } = result;
              return { execution_id, status, description, progress };
            }
            const jobId = record.correlation.job_id;
            if (jobId) {
              await jobs.waitForCompletion(jobId);
              const refreshed = view(await executions.get(cwd, record.execution_id)) ?? result;
              const logs = await jobs.logs(cwd, jobId);
              return {
                ...refreshed,
                stdout: logs?.stdout.slice(-4000),
                stderr: logs?.stderr.slice(-4000),
              };
            }
            return result;
          }),
        )
      ).filter((result) => result !== null);
    }

    const execution = await executions.get(cwd, operation.executionId);
    if (operation.action === "execution_observations") {
      if (execution?.correlation.session_id !== sessionId)
        throw new Error("Execution not found in this session");
      return {
        execution_id: execution.execution_id,
        status: execution.status,
        ...previewWorkspaceChanges(
          execution.result.workspace_changes_observed ?? [],
          operation.offset,
          true,
        ),
      };
    }
    const result = view(execution);
    if (!execution || !result) throw new Error("Background execution not found in this session");
    if (isBackgroundNotebook(execution)) {
      if (operation.action !== "execution_cancel") return result;
      if (!notebooks) throw new Error("Background Notebook execution is unavailable");
      return view(await notebooks.cancel(cwd, operation.executionId)) ?? result;
    }
    const jobId = execution.correlation.job_id!;
    if (operation.action === "execution_cancel") await jobs.cancel(cwd, jobId);
    const record = await jobs.get(cwd, jobId);
    if (record && record.status !== "running" && record.status !== "pending")
      await jobs.waitForCompletion(jobId);
    const logs = await jobs.logs(cwd, jobId);
    const current = view(await executions.get(cwd, operation.executionId)) ?? result;
    return {
      ...current,
      ...(logs ? { stdout: logs.stdout.slice(-32_000), stderr: logs.stderr.slice(-32_000) } : {}),
    };
  };
}
