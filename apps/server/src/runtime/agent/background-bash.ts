import { previewWorkspaceChanges } from "../executions/workspace-change-preview.js";
import { createHash, randomUUID } from "node:crypto";
import type { HandleBackgroundExecution } from "./agent-runtime-client.js";
import {
  backgroundArtifactPublishErrorsSchema,
  backgroundExecutionProgressSchema,
  type BackgroundExecutionResult,
} from "./worker/background-bash-contract.js";
import type { ConversationEventHub } from "../events/conversation-event-hub.js";
import { ExecutionBudgetLedger } from "../executions/execution-budget.js";
import type { ExecutionRepository } from "../executions/execution-repository.js";
import { withWorkspaceAdmission } from "../workspace/workspace-lifecycle.js";
import { isBackgroundNotebook, type BackgroundNotebookRuns } from "./background-notebook.js";
import { waitForExecution } from "./background-execution-wait.js";
import type { JobCoordinator } from "../jobs/job-coordinator.js";

export function backgroundBashHandler(
  jobs: JobCoordinator,
  executions: ExecutionRepository,
  events: ConversationEventHub,
  notebooks?: BackgroundNotebookRuns,
  allowBash = true,
): HandleBackgroundExecution {
  const snapshots = new Map<
    string,
    { cwd: string; sessionId: string; ids: string[]; expires: number }
  >();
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
      const publishErrors = backgroundArtifactPublishErrorsSchema.safeParse(
        record.result.artifact_publish_errors,
      );
      return {
        execution_id: record.execution_id,
        status: record.status,
        ...(publishErrors.success ? { artifact_publish_errors: publishErrors.data } : {}),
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
      for (const [id, snapshot] of snapshots)
        if (snapshot.expires <= Date.now()) snapshots.delete(id);
      let id: string;
      let offset: number;
      let snapshot;
      if (operation.cursor) {
        const [key, index] = operation.cursor.split(".");
        id = key!;
        offset = Number(index);
        snapshot = snapshots.get(id);
        if (
          !snapshot ||
          snapshot.cwd !== cwd ||
          snapshot.sessionId !== sessionId ||
          offset >= snapshot.ids.length
        )
          throw new Error("Execution list cursor expired or invalid. Start a new list.");
      } else {
        id = randomUUID();
        offset = 0;
        snapshot = {
          cwd,
          sessionId,
          ids: await executions.backgroundExecutionIds(cwd, sessionId),
          expires: Date.now() + 10 * 60_000,
        };
      }
      const total = snapshot.ids.length;
      const ids = snapshot.ids.slice(offset, offset + 100);
      const records = await executions.executionPageRows(cwd, sessionId, ids);
      const page: {
        executions: BackgroundExecutionResult[];
        total: number;
        next_cursor: string | null;
      } = { executions: [], total, next_cursor: null };
      for (const [index, executionId] of ids.entries()) {
        const next = offset + index + 1;
        const nextCursor = next < total ? `${id}.${next}` : null;
        const record = records.get(executionId);
        if (!record) {
          page.next_cursor = nextCursor;
          continue;
        }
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
        const cursor = page.next_cursor;
        page.next_cursor = nextCursor;
        if (Buffer.byteLength(JSON.stringify(page)) > 8 * 1024) {
          page.executions.pop();
          page.next_cursor = cursor;
          break;
        }
      }
      if (page.next_cursor && !snapshots.has(id)) {
        if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(id, snapshot);
      }
      return page;
    }

    if (operation.action === "execution_notifications")
      return (await executions.pendingBackgroundNotifications(cwd, sessionId)).map((record) => ({
        execution_id: record.execution_id,
        status: record.status,
        source_operation_id: record.correlation.operation_id,
        tool: record.kind === "job" ? ("bash" as const) : ("notebook_run" as const),
      }));

    if (operation.action === "execution_acknowledge") {
      await executions.acknowledgeBackgroundNotification(cwd, sessionId, operation.executionId);
      return [];
    }

    if (operation.action === "execution_detach") {
      const record = await executions.releaseForegroundWait(cwd, operation.executionId, sessionId);
      if (!record) throw new Error("Background execution not found in this session");
    }

    if (operation.action === "execution_wait") {
      return waitForExecution(
        cwd,
        operation.executionId,
        async () => {
          const record = await executions.get(cwd, operation.executionId);
          const result =
            record?.request.completion_notification === "handled" ? null : view(record);
          return result
            ? { execution_id: result.execution_id, status: result.status }
            : { execution_id: operation.executionId, status: "lost" as const, unavailable: true };
        },
        signal,
      );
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
