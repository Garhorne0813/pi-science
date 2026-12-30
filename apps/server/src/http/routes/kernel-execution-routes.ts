import {
  beginKernelBatchRequestSchema,
  captureKernelWorkspaceChanges,
  executeCellRequestSchema,
  preview,
  startKernelExecution,
} from "../../runtime/kernel/kernel-execution.js";
export { executeCellRequestSchema } from "../../runtime/kernel/kernel-execution.js";
import {
  authorizeKernelPolicy,
  authorizeKernelExecution,
  SANDBOX_GRANT_HEADER,
} from "../../runtime/sandbox/kernel-authorization.js";
import type { SandboxPolicy } from "../../runtime/sandbox/policy.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerConfig } from "../../config/config.js";
import {
  executionRepository,
  type ExecutionRepository,
} from "../../runtime/executions/execution-repository.js";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import type { WorkspaceEnvironmentService } from "../../runtime/workspace/workspace-environment.js";
import {
  KernelBatchConflict,
  type KernelStreamEvent,
  type NodeKernelManager,
} from "../../runtime/kernel/node-kernel-manager.js";

/**
 * Executes cells with the Node-owned kernel manager: Node spawns the
 * project's kernel bridge directly, records execution evidence, and detects
 * files created or modified in the workspace. No Python worker round trip.
 */
export function registerKernelExecutionRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  environments: WorkspaceEnvironmentService,
  kernels: NodeKernelManager,
  executions: ExecutionRepository = executionRepository,
): void {
  const authorizeCurrentRevision = async (
    cwd: string,
    revision: string | undefined,
    grant: string | string[] | undefined,
    batchId?: string,
  ) => {
    const binding = await environments.binding(cwd);
    if (binding?.revision_id !== revision) {
      if (batchId)
        throw new KernelBatchConflict(
          "The workspace environment changed. Restart the Notebook batch.",
        );
      throw new Error(
        "The workspace environment changed while this cell was queued. Run the cell again.",
      );
    }
    return authorizeKernelPolicy(cwd, revision, grant, config.internalToken, "notebook_run");
  };

  app.get("/api/kernels/status", async () => kernels.status());

  app.post("/api/kernels/shutdown-all", async () => {
    await kernels.shutdownAll();
    return { ok: true };
  });

  app.post("/api/kernels/:notebook_id/shutdown", async (request, reply) => {
    const notebookId = (request.params as { notebook_id?: unknown }).notebook_id;
    if (typeof notebookId !== "string" || !notebookId)
      return reply.code(400).send({ error: "Missing notebook id" });
    const cwdValue = (request.query as { cwd?: unknown }).cwd;
    let cwd: string | undefined;
    if (cwdValue !== undefined) {
      try {
        cwd = await validateWorkspaceCwd(String(cwdValue));
      } catch (error) {
        return reply
          .code(403)
          .send({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    const language = (request.query as { language?: unknown }).language;
    await kernels.shutdownNotebook(
      notebookId,
      cwd,
      language === undefined ? undefined : String(language),
    );
    return { ok: true };
  });

  app.post("/api/kernels/:notebook_id/interrupt", async (request, reply) => {
    const notebookId = (request.params as { notebook_id?: unknown }).notebook_id;
    if (typeof notebookId !== "string" || !notebookId)
      return reply.code(400).send({ error: "Missing notebook id" });
    const cwdValue = (request.query as { cwd?: unknown }).cwd;
    if (cwdValue === undefined) return reply.code(400).send({ error: "Missing cwd" });
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(String(cwdValue));
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    const language = (request.query as { language?: unknown }).language;
    const interrupted = await kernels.interruptNotebook(
      notebookId,
      cwd,
      language === undefined ? undefined : String(language),
    );
    return { ok: interrupted };
  });

  app.post("/api/kernels/batches", async (request, reply) => {
    const parsed = beginKernelBatchRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid Notebook batch request" });
    try {
      const cwd = await validateWorkspaceCwd(
        String((request.query as { cwd?: unknown }).cwd ?? "."),
      );
      const { status: environment } = await environments.resolveExecutionEnvironment(cwd);
      const { policy, operationId } = await authorizeKernelExecution(
        cwd,
        environment.revision_id,
        request.headers[SANDBOX_GRANT_HEADER],
        config.internalToken,
        "notebook_run",
      );
      const batch = await kernels.beginBatch(
        {
          cwd,
          language: parsed.data.language,
          notebookId: parsed.data.notebook_id,
          sessionId: policy.owner ?? parsed.data.session_id,
          kernelInstanceId: parsed.data.kernel_instance_id,
        },
        { revision: environment.revision_id, owner: policy.owner, operationId },
        parsed.data.clean_kernel,
      );
      if (reply.raw.destroyed) {
        kernels.endBatch(cwd, batch);
        return reply;
      }
      return { batch_id: batch, environment_revision_id: environment.revision_id };
    } catch (error) {
      if (!(error instanceof KernelBatchConflict))
        request.log.warn({ err: error }, "Notebook batch admission failed");
      return reply
        .code(error instanceof KernelBatchConflict ? 409 : 403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete("/api/kernels/batches/:id", async (request, reply) => {
    const cwd = await validateWorkspaceCwd(String((request.query as { cwd?: unknown }).cwd ?? "."));
    kernels.endBatch(cwd, (request.params as { id: string }).id);
    return reply.code(204).send();
  });

  async function execute(request: FastifyRequest, reply: FastifyReply, stream: boolean) {
    const parsed = executeCellRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid kernel execution request" });
    const cwdValue = String((request.query as { cwd?: unknown }).cwd ?? ".");
    let cwd: string;
    try {
      cwd = await validateWorkspaceCwd(cwdValue);
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }

    const body = parsed.data;
    const { status: environment } = await environments.resolveExecutionEnvironment(cwd);
    if (body.environment_revision_id && environment.revision_id !== body.environment_revision_id) {
      return reply.code(409).send({
        error: body.batch_id
          ? "The workspace environment changed. Restart the Notebook batch."
          : "Requested environment revision is not bound to this workspace",
      });
    }
    let policy: SandboxPolicy;
    let operationId: string | undefined;
    try {
      ({ policy, operationId } = await authorizeKernelExecution(
        cwd,
        environment.revision_id,
        request.headers[SANDBOX_GRANT_HEADER],
        config.internalToken,
        "notebook_run",
      ));
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    if (policy.owner) body.session_id = policy.owner;
    const controller = new AbortController();
    const disconnect = () => {
      if (!reply.raw.writableEnded) controller.abort(new Error("Kernel client disconnected"));
    };
    reply.raw.once("close", disconnect);
    const kernelTimeoutMs = Math.max(
      config.upstreamTimeoutMs,
      (body.timeout_seconds ?? 120) * 1_000 + 5_000,
    );
    let started: Awaited<ReturnType<typeof startKernelExecution>> | undefined;
    let streaming = false;
    let evidenceSince: string | undefined;
    let overlappingExecution = false;
    let outputEvidence: ReturnType<typeof captureOutputs> | undefined;
    async function captureOutputs(cellResult?: string | null) {
      if (!started || evidenceSince === undefined) return undefined;
      const { before, execution, activity } = started;
      try {
        const overlap =
          overlappingExecution ||
          (await executions.hasOverlappingFileExecution(
            cwd,
            execution.execution_id,
            evidenceSince,
          ));
        return await captureKernelWorkspaceChanges(
          cwd,
          before,
          policy,
          activity,
          body,
          execution.execution_id,
          cellResult,
          overlap,
        );
      } catch (error) {
        request.log.warn(
          { err: error, execution_id: execution.execution_id },
          "Kernel output evidence capture failed",
        );
        return undefined;
      }
    }
    try {
      // Older writers are tracked by the execution repository. Include the
      // entire baseline snapshot in the overlap window.
      const since = new Date().toISOString();
      started = await startKernelExecution(
        executions,
        cwd,
        body,
        policy,
        environment,
        kernelTimeoutMs,
        request.id,
        operationId,
      );
      const { execution, activity } = started;
      overlappingExecution = await executions.hasOverlappingFileExecution(
        cwd,
        execution.execution_id,
        since,
      );
      evidenceSince = since;
      if (stream) {
        reply.hijack();
        streaming = true;
      }
      if (stream) {
        reply.raw.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-cache",
          "x-accel-buffering": "no",
          "x-pi-science-kernel": "node",
          "x-request-id": request.id,
        });
        reply.raw.write(
          JSON.stringify({ type: "started", execution_id: execution.execution_id }) + "\n",
        );
      }
      const result = await kernels.execute({
        sandboxPolicy: policy,
        workspaceActivity: activity.handle,
        authorize: () =>
          authorizeCurrentRevision(
            cwd,
            environment.revision_id,
            request.headers[SANDBOX_GRANT_HEADER],
            body.batch_id,
          ),
        abortSignal: controller.signal,
        language: body.language,
        code: body.code,
        cwd,
        environment,
        notebookId: body.notebook_id,
        sessionId: body.session_id,
        kernelInstanceId: body.kernel_instance_id,
        batchId: body.batch_id,
        batchOperationId: operationId,
        environmentRevisionId: environment.revision_id,
        timeoutMs: (body.timeout_seconds ?? 120) * 1_000,
        ...(stream
          ? {
              onEvent: (event: KernelStreamEvent) => {
                if (!reply.raw.destroyed) reply.raw.write(JSON.stringify(event) + "\n");
              },
            }
          : {}),
      });
      const {
        observedPaths,
        files,
        artifacts,
        failures = [],
        attributionSkipped,
      } = (await (outputEvidence ??= captureOutputs(
        result.ok && !result.interrupted ? (result.result ?? null) : undefined,
      ))) ?? {};
      const error = result.error;
      await executions.finish(cwd, execution.execution_id, {
        status: controller.signal.aborted
          ? "cancelled"
          : result.interrupted
            ? "interrupted"
            : result.ok
              ? "succeeded"
              : "failed",
        producer: "node-kernel-gateway",
        result: {
          ok: result.ok,
          http_status: 200,
          stdout_preview: preview(result.stdout),
          stderr_preview: preview(result.stderr),
          output_preview: preview(result.result),
          mime: result.mime,
          outputs: result.outputs ?? [],
          ...(error ? { error } : {}),
          workspace_changes_observed: observedPaths,
          ...(attributionSkipped ? { artifact_attribution_skipped: attributionSkipped } : {}),
          ...(failures.length ? { artifact_publish_errors: failures } : {}),
        },
        files,
        artifacts,
      });
      await activity.close();
      const warnings = failures.length ? { artifact_publish_errors: failures } : {};
      const published = body.result_artifact ? { artifact_refs: artifacts ?? [] } : {};
      if (!stream)
        return reply.send(
          withExecutionId({ ...result, ...warnings, ...published }, execution.execution_id),
        );
      if (!reply.raw.destroyed) {
        reply.raw.write(
          JSON.stringify({
            type: "result",
            ...result,
            ...warnings,
            ...published,
            execution_id: execution.execution_id,
          }) + "\n",
        );
        reply.raw.end();
      }
      return reply;
    } catch (error) {
      const batchConflict = error instanceof KernelBatchConflict;
      const timedOut = error instanceof Error && error.name === "KernelTimeoutError";
      const message = timedOut
        ? "kernel timed out"
        : error instanceof Error
          ? error.message
          : "kernel unavailable";
      if (started) {
        const { execution } = started;
        const {
          observedPaths,
          files,
          artifacts,
          failures = [],
          attributionSkipped,
        } = (batchConflict ? undefined : await (outputEvidence ??= captureOutputs())) ?? {};
        await executions.finish(cwd, execution.execution_id, {
          status: timedOut ? "timed_out" : controller.signal.aborted ? "cancelled" : "failed",
          producer: "node-kernel-gateway",
          result: {
            ok: false,
            error: message,
            workspace_changes_observed: observedPaths,
            ...(attributionSkipped ? { artifact_attribution_skipped: attributionSkipped } : {}),
            ...(failures.length ? { artifact_publish_errors: failures } : {}),
          },
          files,
          artifacts,
        });
      }
      const executionId = started?.execution.execution_id;
      if (!streaming)
        return reply
          .code(batchConflict ? 409 : timedOut ? 504 : 500)
          .send({ error: message, execution_id: executionId, request_id: request.id });
      if (!reply.raw.destroyed) {
        reply.raw.write(
          JSON.stringify({
            type: "result",
            ok: false,
            error: message,
            execution_id: executionId,
          }) + "\n",
        );
        reply.raw.end();
      }
      return reply;
    } finally {
      reply.raw.removeListener("close", disconnect);
      await started?.activity.close();
    }
  }
  app.post("/api/kernels/execute", (request, reply) => execute(request, reply, false));
  app.post("/api/kernels/execute-stream", (request, reply) => execute(request, reply, true));
}

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function withExecutionId(value: unknown, executionId: string): Record<string, unknown> {
  return { ...objectValue(value), execution_id: executionId };
}
