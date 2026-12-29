import {
  boundedNotebookOutputs,
  editNotebook,
  NotebookCellRevisionConflict,
  NotebookRevisionConflict,
  readNotebook,
  responseDocument,
  writeNotebookOutput,
} from "../../runtime/notebooks/notebook-files.js";
import type { NotebookEditOperation } from "../../runtime/notebooks/notebook-document.js";
import {
  authorizeKernelPolicy,
  authorizeKernelExecution,
  SANDBOX_GRANT_HEADER,
} from "../../runtime/sandbox/kernel-authorization.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import { recordProvenance } from "../../runtime/artifacts/provenance.js";
import { recordWorkspaceMutation } from "../../runtime/artifacts/execution-output-evidence.js";
import {
  executionRepository,
  type ExecutionRepository,
} from "../../runtime/executions/execution-repository.js";
import type { NotebookService } from "../../runtime/notebooks/notebook-service.js";
async function cwdFromQuery(query: { cwd?: unknown }, fallback = "."): Promise<string> {
  const value = query.cwd ?? fallback;
  return validateWorkspaceCwd(String(value));
}

function notebookPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Notebook path is required");
  const normalized = value.trim().replaceAll("\\", "/");
  if (!normalized.toLowerCase().endsWith(".ipynb"))
    throw new Error("Notebook path must point to a .ipynb file");
  return normalized;
}

function parseNotebookEditOperations(value: unknown): NotebookEditOperation[] {
  if (!Array.isArray(value)) throw new Error("operations must be an array");
  return value.map((candidate, index) => {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate))
      throw new Error(`Invalid notebook edit at index ${index}`);
    const operation = candidate as Record<string, unknown>;
    const action = operation.action;
    if (operation.action === "replace_source" && typeof operation.source === "string") {
      if (typeof operation.cell_id !== "string" || !operation.cell_id.trim())
        throw new Error(`Notebook edit ${index} requires cell_id`);
      if (
        operation.cell_type !== undefined &&
        (typeof operation.cell_type !== "string" ||
          !["code", "markdown", "raw"].includes(operation.cell_type))
      )
        throw new Error(`Invalid cell_type at notebook edit ${index}`);
      return {
        cell_id: operation.cell_id,
        action: "replace_source",
        source: operation.source,
        ...(typeof operation.cell_type === "string" ? { cell_type: operation.cell_type } : {}),
      };
    }
    if (
      action === "clear_outputs" &&
      typeof operation.cell_id === "string" &&
      operation.cell_id.trim()
    )
      return { cell_id: operation.cell_id, action: "clear_outputs" };
    if (
      action === "delete_cell" &&
      typeof operation.cell_id === "string" &&
      operation.cell_id.trim()
    )
      return { cell_id: operation.cell_id, action: "delete_cell" };
    if (
      action === "insert_cell" &&
      typeof operation.source === "string" &&
      typeof operation.cell_type === "string" &&
      ["code", "markdown", "raw"].includes(operation.cell_type)
    ) {
      if (
        operation.cell_id !== undefined &&
        (typeof operation.cell_id !== "string" || !operation.cell_id.trim())
      )
        throw new Error(`Invalid inserted cell_id at notebook edit ${index}`);
      if (
        operation.before_cell_id !== undefined &&
        (typeof operation.before_cell_id !== "string" || !operation.before_cell_id.trim())
      )
        throw new Error(`Invalid before_cell_id at notebook edit ${index}`);
      return {
        action: "insert_cell",
        source: operation.source,
        cell_type: operation.cell_type,
        ...(typeof operation.cell_id === "string" ? { cell_id: operation.cell_id } : {}),
        ...(typeof operation.before_cell_id === "string"
          ? { before_cell_id: operation.before_cell_id }
          : {}),
      };
    }
    throw new Error(`Unsupported notebook edit action at index ${index}`);
  });
}

function parseExpectedCellRevisions(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("expected_cell_revisions must be an object");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  if (entries.length > 50) throw new Error("expected_cell_revisions may contain at most 50 cells");
  const revisions: Record<string, string> = {};
  for (const [cellId, revision] of entries) {
    if (!cellId.trim()) throw new Error("expected_cell_revisions contains an empty cell id");
    if (typeof revision !== "string" || !/^[0-9a-f]{64}$/i.test(revision)) {
      throw new Error(`expected_cell_revisions.${cellId} must be a SHA-256 hex digest`);
    }
    revisions[cellId] = revision.toLowerCase();
  }
  return revisions;
}

function notebookFileError(reply: FastifyReply, error: unknown, path: string) {
  if (
    error instanceof Error &&
    /escapes the workspace|must be relative|metadata paths/i.test(error.message)
  ) {
    return reply.code(403).send({ error: error.message });
  }
  if ((error as NodeJS.ErrnoException).code === "ENOENT")
    return reply.code(404).send({ error: `Notebook not found: ${path}` });
  return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
}

export function registerNotebookRoutes(
  app: FastifyInstance,
  notebooks: NotebookService,
  internalToken?: string,
  executions: ExecutionRepository = executionRepository,
): void {
  app.get("/api/notebooks/document", async (request, reply) => {
    const query = request.query as { cwd?: unknown; path?: unknown; include_outputs?: unknown };
    let root: string;
    let path: string;
    try {
      root = await cwdFromQuery(query);
      path = notebookPath(query.path);
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    try {
      const grant = request.headers[SANDBOX_GRANT_HEADER];
      const policy =
        grant === undefined
          ? undefined
          : await authorizeKernelPolicy(root, undefined, grant, internalToken, "notebook_read");
      const notebook = await readNotebook(root, path, policy);
      return {
        path: notebook.path,
        sha256: notebook.sha256,
        document: responseDocument(
          notebook.document,
          query.include_outputs !== "false" && query.include_outputs !== "0",
        ),
      };
    } catch (error) {
      return notebookFileError(reply, error, path);
    }
  });

  app.post("/api/notebooks/edit", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    let root: string;
    let path: string;
    let operations: NotebookEditOperation[];
    try {
      root = await cwdFromQuery(request.query as { cwd?: unknown });
      path = notebookPath(body.path);
      operations = parseNotebookEditOperations(body.operations);
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    const expectedSha =
      body.expected_sha256 === undefined ? undefined : String(body.expected_sha256);
    if (expectedSha !== undefined && !/^[0-9a-f]{64}$/i.test(expectedSha))
      return reply.code(400).send({ error: "expected_sha256 must be a SHA-256 hex digest" });
    let expectedCellRevisions: Record<string, string> | undefined;
    try {
      expectedCellRevisions = parseExpectedCellRevisions(body.expected_cell_revisions);
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }

    try {
      const grant = request.headers[SANDBOX_GRANT_HEADER];
      const authorization =
        grant === undefined
          ? undefined
          : await authorizeKernelExecution(root, undefined, grant, internalToken, "notebook_edit");
      const session =
        authorization?.policy.owner ?? (typeof body.session_id === "string" ? body.session_id : "");
      const policy = authorization?.policy;
      const result = await recordWorkspaceMutation(
        executions,
        root,
        "notebook_edit",
        {
          ...(session ? { session_id: session } : {}),
          ...(authorization?.operationId ? { operation_id: authorization.operationId } : {}),
        },
        () => editNotebook(root, path, policy, expectedSha, operations, expectedCellRevisions),
      );
      await recordProvenance(root, {
        path: result.path,
        tool: "notebook_edit",
        session_id: session,
        content: result.serialized,
        diff: `changed cells: ${result.changed_cell_ids.join(", ")}`,
      });
      return {
        ok: true,
        path: result.path,
        sha256: result.sha256,
        changed_cell_ids: result.changed_cell_ids,
        stale_cell_ids: result.stale_cell_ids,
        inserted_cell_ids: result.inserted_cell_ids,
        deleted_cell_ids: result.deleted_cell_ids,
      };
    } catch (error) {
      if (error instanceof NotebookRevisionConflict) {
        return reply.code(409).send({
          error: error.message,
          expected_sha256: error.expected,
          actual_sha256: error.actual,
        });
      }
      if (error instanceof NotebookCellRevisionConflict) {
        return reply.code(409).send({
          error: error.message,
          expected_cell_revisions: error.expected,
          actual_cell_revisions: error.actual,
        });
      }
      return notebookFileError(reply, error, path);
    }
  });

  app.post("/api/notebooks/output", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    let root: string;
    let path: string;
    let cellId: string;
    let executionCount: number | null;
    let outputs: unknown[];
    try {
      root = await cwdFromQuery(request.query as { cwd?: unknown });
      path = notebookPath(body.path);
      if (typeof body.cell_id !== "string" || !body.cell_id.trim())
        throw new Error("cell_id is required");
      cellId = body.cell_id;
      if (body.execution_count === null) executionCount = null;
      else if (
        typeof body.execution_count === "number" &&
        Number.isInteger(body.execution_count) &&
        body.execution_count >= 0
      )
        executionCount = body.execution_count;
      else throw new Error("execution_count must be a non-negative integer or null");
      outputs = boundedNotebookOutputs(body.outputs);
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    const expectedSha =
      body.expected_sha256 === undefined ? undefined : String(body.expected_sha256);
    if (expectedSha === undefined)
      return reply
        .code(400)
        .send({ error: "expected_sha256 is required for notebook output updates" });
    if (expectedSha !== undefined && !/^[0-9a-f]{64}$/i.test(expectedSha))
      return reply.code(400).send({ error: "expected_sha256 must be a SHA-256 hex digest" });

    try {
      const grant = request.headers[SANDBOX_GRANT_HEADER];
      const authorization =
        grant === undefined
          ? undefined
          : await authorizeKernelExecution(root, undefined, grant, internalToken, "notebook_run");
      const session =
        authorization?.policy.owner ?? (typeof body.session_id === "string" ? body.session_id : "");
      const policy = authorization?.policy;
      const result = await recordWorkspaceMutation(
        executions,
        root,
        "notebook_run",
        {
          ...(session ? { session_id: session } : {}),
          ...(authorization?.operationId ? { operation_id: authorization.operationId } : {}),
        },
        () =>
          writeNotebookOutput(root, path, policy, expectedSha, {
            cell_id: cellId,
            execution_count: executionCount,
            outputs,
          }),
      );
      await recordProvenance(root, {
        path: result.path,
        tool: "notebook_run",
        session_id: session,
        ...(typeof body.execution_id === "string" ? { execution_id: body.execution_id } : {}),
        content: result.serialized,
        diff: `updated execution output for cell ${cellId}${typeof body.execution_id === "string" ? ` (${body.execution_id})` : ""}`,
      });
      return {
        ok: true,
        path: result.path,
        sha256: result.sha256,
        cell_id: cellId,
        execution_count: executionCount,
        output_count: outputs.length,
      };
    } catch (error) {
      if (error instanceof NotebookRevisionConflict) {
        return reply.code(409).send({
          error: error.message,
          expected_sha256: error.expected,
          actual_sha256: error.actual,
        });
      }
      return notebookFileError(reply, error, path);
    }
  });

  app.get("/api/notebooks", async (request, reply) => {
    try {
      const cwd = await cwdFromQuery(request.query as { cwd?: unknown });
      return await notebooks.list(cwd);
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/notebooks/jupyter/env-status", async (request, reply) => {
    try {
      const cwd = await cwdFromQuery(request.query as { cwd?: unknown });
      return await notebooks.envStatus(cwd);
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/notebooks/jupyter/status", async (request, reply) => {
    try {
      const query = request.query as { cwd?: unknown };
      const cwd = query.cwd === undefined ? undefined : await cwdFromQuery(query, ".");
      const payload = notebooks.status(cwd);
      if (cwd !== undefined) payload.env_ready = (await notebooks.envStatus(cwd)).ready;
      return payload;
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/api/notebooks/jupyter/setup", async (request, reply) => {
    let cwd: string;
    try {
      cwd = await cwdFromQuery(request.query as { cwd?: unknown });
    } catch (error) {
      return reply
        .code(403)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    });
    const write = (event: unknown) => {
      if (!reply.raw.destroyed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    try {
      await notebooks.setup(cwd, write);
    } catch (error) {
      write({ status: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (!reply.raw.destroyed) reply.raw.end();
    }
    return reply;
  });

  app.post("/api/notebooks/jupyter/start", async (request, reply) => {
    try {
      const cwd = await cwdFromQuery(request.query as { cwd?: unknown });
      return await notebooks.start(cwd);
    } catch (error) {
      return reply
        .code(error instanceof Error && /already running/i.test(error.message) ? 409 : 400)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/notebooks/jupyter/stop", async (request, reply) => {
    try {
      const query = request.query as { cwd?: unknown };
      const cwd = query.cwd === undefined ? undefined : await cwdFromQuery(query, ".");
      return notebooks.stop(cwd);
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
