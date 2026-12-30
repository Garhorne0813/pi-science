import type { TSchema } from "typebox";

/** Translate notebook operations into requests to the Node-owned document, kernel,
 * and execution APIs. The caller supplies the authorized workspace and session. */
interface NotebookOperationContext {
  cwd?: string;
  sessionId?: string;
  sandboxGrant?: string;
  signal?: AbortSignal;
  onUpdate?: (update: { content: []; details: { progress: Record<string, unknown> } }) => void;
}

interface NotebookOperation {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: TSchema;
  execute(
    params: unknown,
    context: NotebookOperationContext,
  ): Promise<{
    content: [{ type: "text"; text: string }];
    details: Record<string, unknown>;
    isError?: boolean;
  }>;
}

import { executionArtifactNamePattern } from "../artifacts/workspace-artifact-publisher.js";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireFileLock, workspaceFile } from "../../storage/persistence.js";

/**
 * Pi tools for file-backed Jupyter notebooks.
 *
 * The extension deliberately stays thin: the Node control plane owns notebook
 * parsing, revision checks, provenance, kernels, and execution records. This
 * adapter only translates Pi tool calls into those APIs so the same state is
 * visible to the browser and to non-agent callers.
 */

const MAX_CELLS_PER_CALL = 50;
const MAX_SOURCE_CHARS = 30_000;
const MAX_OUTPUT_CHARS = 12_000;
const MAX_IMAGE_OUTPUT_CHARS = 4_000_000;
const INTERNAL_TOKEN_HEADER = "x-pi-science-internal-token";

const NOTEBOOK_READ_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["path"],
  properties: {
    path: { type: "string", description: "Workspace-relative path to a .ipynb file" },
    cell_ids: {
      type: "array",
      maxItems: MAX_CELLS_PER_CALL,
      items: { type: "string" },
      description: "Optional stable cell ids to select",
    },
    include_outputs: {
      type: "boolean",
      default: true,
      description: "Include bounded output previews",
    },
  },
};

const NOTEBOOK_EDIT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["path", "operations"],
  properties: {
    path: { type: "string", description: "Workspace-relative path to a .ipynb file" },
    expected_sha256: {
      type: "string",
      description: "Revision returned by notebook_read; prevents overwriting a newer edit",
    },
    expected_cell_revisions: {
      type: "object",
      maxProperties: MAX_CELLS_PER_CALL,
      additionalProperties: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      description:
        "Optional cell revisions returned by notebook_read; protects only the targeted cells from concurrent edits",
    },
    operations: {
      type: "array",
      minItems: 1,
      maxItems: MAX_CELLS_PER_CALL,
      items: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["cell_id", "action", "source"],
            properties: {
              cell_id: { type: "string" },
              action: { type: "string", enum: ["replace_source"] },
              source: { type: "string" },
              cell_type: { type: "string", enum: ["code", "markdown", "raw"] },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["cell_id", "action"],
            properties: {
              cell_id: { type: "string" },
              action: { type: "string", enum: ["clear_outputs"] },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["action", "source", "cell_type"],
            properties: {
              action: { type: "string", enum: ["insert_cell"] },
              cell_id: { type: "string" },
              before_cell_id: { type: "string" },
              source: { type: "string" },
              cell_type: { type: "string", enum: ["code", "markdown", "raw"] },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["cell_id", "action"],
            properties: {
              cell_id: { type: "string" },
              action: { type: "string", enum: ["delete_cell"] },
            },
          },
        ],
      },
    },
  },
};

const NOTEBOOK_RUN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["path", "cell_ids"],
  properties: {
    result_artifact: {
      type: "string",
      pattern: executionArtifactNamePattern,
      description:
        "Archive the last cell's returned value (its text representation) with this filename, independently of workspace writes.",
    },
    path: { type: "string", description: "Workspace-relative path to a .ipynb file" },
    cell_ids: {
      type: "array",
      minItems: 1,
      maxItems: MAX_CELLS_PER_CALL,
      items: { type: "string" },
      description: "Stable cell ids to execute, in order",
    },
    clean_kernel: {
      type: "boolean",
      default: false,
      description: "Restart the notebook kernel before executing",
    },
    continue_on_error: {
      type: "boolean",
      default: false,
      description: "Continue with later cells after a failed cell",
    },
    timeout_seconds: { type: "integer", minimum: 1, maximum: 600, default: 120 },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}\n… [truncated]`;
}

function buildToolResult(
  message: string,
  details: Record<string, unknown>,
): { content: [{ type: "text"; text: string }]; details: Record<string, unknown> } {
  return { content: [{ type: "text", text: message }], details };
}

function errorToolResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...buildToolResult(`Notebook tool error: ${message}`, { error: message }),
    isError: true,
  };
}

function backendBaseUrl(): string {
  return (process.env.PI_SCIENCE_BACKEND_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
}

function workspaceCwd(ctx: any): string {
  return typeof ctx?.cwd === "string" && ctx.cwd
    ? ctx.cwd
    : process.env.PI_WORKSPACE_DIR || process.cwd();
}

function sessionId(ctx: any): string | undefined {
  for (const candidate of [ctx?.sessionId, ctx?.session_id]) {
    if (typeof candidate === "string" && candidate) return candidate;
  }
  return undefined;
}

function requestJson<T>(path: string, init?: RequestInit, signal?: AbortSignal): Promise<T> {
  return notebookApiRequest(backendBaseUrl, process.env.PI_SCIENCE_INTERNAL_TOKEN)<T>(
    path,
    init,
    signal,
  );
}

export function notebookApiRequest(getBaseUrl: () => string, token?: string) {
  return async function request<T>(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<T> {
    // Agent runtimes do not have the browser's HttpOnly cookie, so forward the
    // control-plane token through the server-provided runtime environment.
    const headers = new Headers(init.headers);
    if (token) headers.set(INTERNAL_TOKEN_HEADER, token);
    const response = await fetch(`${getBaseUrl()}${path}`, {
      ...init,
      headers,
      signal: signal ?? init.signal,
    });
    const raw = await response.text();
    let payload: unknown = {};
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = { error: raw };
      }
    }
    if (!response.ok) {
      const message =
        isRecord(payload) && typeof payload.error === "string"
          ? payload.error
          : `${response.status} ${response.statusText}`;
      const failure = new Error(message);
      (failure as Error & { status?: number; payload?: unknown }).status = response.status;
      (failure as Error & { status?: number; payload?: unknown }).payload = payload;
      throw failure;
    }
    return payload as T;
  };
}

function documentQuery(cwd: string, path: string, includeOutputs: boolean): string {
  return new URLSearchParams({
    cwd,
    path,
    include_outputs: includeOutputs ? "true" : "false",
  }).toString();
}

function sourceText(value: unknown): string {
  return Array.isArray(value)
    ? value.map((line) => String(line)).join("")
    : typeof value === "string"
      ? value
      : "";
}

function stableNotebookId(path: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < path.length; index += 1) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `file-${(hash >>> 0).toString(16)}`;
}

function notebookDocument(payload: unknown): {
  path: string;
  sha256: string;
  document: Record<string, unknown> & { cells: Record<string, unknown>[] };
} {
  if (
    !isRecord(payload) ||
    typeof payload.path !== "string" ||
    typeof payload.sha256 !== "string" ||
    !isRecord(payload.document) ||
    !Array.isArray(payload.document.cells)
  ) {
    throw new Error("Control plane returned an invalid notebook document");
  }
  const cells = payload.document.cells.filter(isRecord);
  if (cells.length !== payload.document.cells.length)
    throw new Error("Control plane returned an invalid notebook cell");
  return { path: payload.path, sha256: payload.sha256, document: { ...payload.document, cells } };
}

function outputPreview(output: unknown): unknown {
  if (!isRecord(output)) return truncate(text(output), MAX_OUTPUT_CHARS);
  const preview: Record<string, unknown> = {};
  for (const key of ["output_type", "name", "ename", "evalue"])
    if (output[key] !== undefined) preview[key] = output[key];
  if (output.text !== undefined) preview.text = truncate(sourceText(output.text), MAX_OUTPUT_CHARS);
  if (Array.isArray(output.traceback))
    preview.traceback = truncate(output.traceback.map(String).join("\n"), MAX_OUTPUT_CHARS);
  if (isRecord(output.data)) {
    preview.data = Object.fromEntries(
      Object.entries(output.data).map(([key, value]) => [
        key,
        truncate(sourceText(value), MAX_OUTPUT_CHARS),
      ]),
    );
  }
  return preview;
}

function projectCell(
  cell: Record<string, unknown>,
  includeOutputs: boolean,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    id: text(cell.id),
    cell_type: text(cell.cell_type),
    source: truncate(sourceText(cell.source), MAX_SOURCE_CHARS),
    execution_count: cell.execution_count ?? null,
    ...(typeof cell.cell_revision === "string" ? { cell_revision: cell.cell_revision } : {}),
  };
  const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
  projected.output_count =
    outputs.length || (typeof cell.output_count === "number" ? cell.output_count : 0);
  if (includeOutputs) projected.outputs = outputs.slice(0, 20).map(outputPreview);
  return projected;
}

function formatRead(payload: {
  path: string;
  sha256: string;
  cells: Record<string, unknown>[];
}): string {
  const lines = [
    `Notebook: ${payload.path}`,
    `Revision: ${payload.sha256}`,
    `Cells: ${payload.cells.length}`,
  ];
  for (const [index, cell] of payload.cells.entries()) {
    lines.push(`\n[${index}] ${text(cell.id)} (${text(cell.cell_type)})`);
    if (typeof cell.cell_revision === "string") lines.push(`Cell revision: ${cell.cell_revision}`);
    lines.push(String(cell.source ?? ""));
    if (Array.isArray(cell.outputs) && cell.outputs.length > 0)
      lines.push(`Outputs: ${cell.outputs.length}`);
  }
  return lines.join("\n");
}

function notebookLanguage(document: Record<string, unknown>): "python" | "r" {
  const metadata = isRecord(document.metadata) ? document.metadata : {};
  const languageInfo = isRecord(metadata.language_info) ? metadata.language_info : {};
  const kernelspec = isRecord(metadata.kernelspec) ? metadata.kernelspec : {};
  const raw = text(
    languageInfo.name || kernelspec.language || kernelspec.name || "python",
  ).toLowerCase();
  if (raw === "r" || raw.startsWith("ir")) return "r";
  if (raw.includes("python")) return "python";
  throw new Error(`Unsupported notebook kernel language: ${raw}`);
}

function executionText(result: Record<string, unknown>, cellId: string): string {
  const executionId = text(
    result.execution_id || (isRecord(result.execution) ? result.execution.execution_id : ""),
  );
  const status = text(
    result.status || (isRecord(result.execution) ? result.execution.status : "unknown"),
  );
  const stdout = text(
    result.stdout ||
      (isRecord(result.execution) && isRecord(result.execution.result)
        ? result.execution.result.stdout_preview
        : ""),
  );
  const stderr = text(
    result.stderr ||
      (isRecord(result.execution) && isRecord(result.execution.result)
        ? result.execution.result.stderr_preview
        : ""),
  );
  const error = text(
    result.error ||
      (isRecord(result.execution) && isRecord(result.execution.result)
        ? result.execution.result.error
        : ""),
  );
  return [
    `${cellId}: ${status}${executionId ? ` (${executionId})` : ""}`,
    error ? truncate(error, MAX_OUTPUT_CHARS) : "",
    stdout ? `stdout:\n${truncate(stdout, MAX_OUTPUT_CHARS)}` : "",
    stderr ? `stderr:\n${truncate(stderr, MAX_OUTPUT_CHARS)}` : "",
    Array.isArray(result.artifact_refs)
      ? JSON.stringify({ artifact_refs: result.artifact_refs })
      : "",
    Array.isArray(result.artifact_publish_errors)
      ? JSON.stringify({ artifact_publish_errors: result.artifact_publish_errors })
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function executionFailed(result: Record<string, unknown>): boolean {
  if (result.ok === false) return true;
  const execution = isRecord(result.execution) ? result.execution : result;
  return ["failed", "cancelled", "interrupted"].includes(text(execution.status).toLowerCase());
}

function boundedMimeValue(key: string, value: string): string {
  if (key.startsWith("image/")) return value.length <= MAX_IMAGE_OUTPUT_CHARS ? value : "";
  return truncate(value, MAX_OUTPUT_CHARS);
}

function kernelOutputs(result: Record<string, unknown>, executionCount: number): unknown[] {
  if (!Array.isArray(result.outputs)) return [];
  return result.outputs.flatMap((value) => {
    if (
      !isRecord(value) ||
      (value.output_type !== "display_data" && value.output_type !== "execute_result") ||
      !isRecord(value.data)
    )
      return [];
    const data: Record<string, string> = {};
    for (const [key, item] of Object.entries(value.data)) {
      if (typeof item !== "string") continue;
      const bounded = boundedMimeValue(key, item);
      if (bounded) data[key] = bounded;
    }
    if (Object.keys(data).length === 0) return [];
    return [
      {
        output_type: value.output_type,
        ...(value.output_type === "execute_result" ? { execution_count: executionCount } : {}),
        data,
      },
    ];
  });
}

function notebookExecutionOutputs(
  result: Record<string, unknown>,
  executionCount: number,
): unknown[] {
  const outputs: unknown[] = [];
  const stdout = text(result.stdout);
  if (stdout)
    outputs.push({
      output_type: "stream",
      name: "stdout",
      text: truncate(stdout, MAX_OUTPUT_CHARS),
    });
  const stderr = text(result.stderr);
  if (stderr)
    outputs.push({
      output_type: "stream",
      name: "stderr",
      text: truncate(stderr, MAX_OUTPUT_CHARS),
    });

  const richOutputs = kernelOutputs(result, executionCount);
  if (richOutputs.length > 0) {
    outputs.push(...richOutputs);
  } else {
    const mime: Record<string, string> = {};
    if (isRecord(result.mime)) {
      for (const [key, value] of Object.entries(result.mime)) {
        if (typeof value !== "string") continue;
        const bounded = boundedMimeValue(key, value);
        if (bounded) mime[key] = bounded;
      }
    }
    const value = result.result;
    if (Object.keys(mime).length > 0 || (value !== null && value !== undefined && text(value))) {
      outputs.push({
        output_type: "execute_result",
        execution_count: executionCount,
        data:
          Object.keys(mime).length > 0
            ? mime
            : { "text/plain": truncate(text(value), MAX_OUTPUT_CHARS) },
      });
    }
  }

  const error = text(result.error);
  if (error) {
    outputs.push({
      output_type: "error",
      ename: result.interrupted === true ? "KeyboardInterrupt" : "ExecutionError",
      evalue: truncate(error, MAX_OUTPUT_CHARS),
      traceback: [truncate(error, MAX_OUTPUT_CHARS)],
    });
  }
  return outputs.slice(0, 20);
}

export const notebookOperations: readonly NotebookOperation[] = [
  {
    name: "notebook_read",
    label: "Read Notebook",
    description:
      "Inspect a file-backed .ipynb by stable cell id, returning source, execution metadata, a revision hash, and bounded output previews.",
    promptSnippet: "Read a .ipynb notebook before editing or running its cells",
    promptGuidelines: [
      "Use cell_ids when you only need a subset of a large notebook; outputs are bounded previews.",
      "Set include_outputs: false when source and cell identity are enough; this tool reads file-backed notebooks, not the transient session notebook.",
    ],
    parameters: NOTEBOOK_READ_SCHEMA,
    async execute(params, ctx) {
      const { signal } = ctx;
      try {
        if (!isRecord(params) || typeof params.path !== "string")
          throw new Error("path is required");
        const cwd = workspaceCwd(ctx);
        const includeOutputs = params.include_outputs !== false;
        const payload = notebookDocument(
          await requestJson(
            `/api/notebooks/document?${documentQuery(cwd, params.path, includeOutputs)}`,
            {
              headers: ctx?.sandboxGrant ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant } : {},
            },
            signal,
          ),
        );
        const selected =
          Array.isArray(params.cell_ids) && params.cell_ids.length > 0
            ? new Set(params.cell_ids.map(text))
            : undefined;
        const cells = payload.document.cells
          .filter((cell) => !selected || selected.has(text(cell.id)))
          .map((cell) => projectCell(cell, includeOutputs));
        if (selected && cells.length !== selected.size)
          throw new Error("One or more requested cell_ids were not found");
        return buildToolResult(formatRead({ path: payload.path, sha256: payload.sha256, cells }), {
          path: payload.path,
          sha256: payload.sha256,
          cells,
        });
      } catch (error) {
        return errorToolResult(error);
      }
    },
  },
  {
    name: "notebook_edit",
    label: "Edit Notebook",
    description:
      "Apply revision-checked source or structural edits to a file-backed .ipynb; never executes code.",
    promptSnippet: "Apply precise source edits to notebook cells with revision protection",
    promptGuidelines: [
      "Pass the sha256 from notebook_read as expected_sha256 for whole-notebook protection; use expected_cell_revisions when unrelated concurrent cell edits should not block this edit.",
      "Use insert_cell with an optional before_cell_id or delete_cell for structural edits; use stable ids returned by notebook_read.",
    ],
    parameters: NOTEBOOK_EDIT_SCHEMA,
    async execute(params, ctx) {
      const { signal } = ctx;
      try {
        if (
          !isRecord(params) ||
          typeof params.path !== "string" ||
          !Array.isArray(params.operations)
        )
          throw new Error("path and operations are required");
        const cwd = workspaceCwd(ctx);
        let expectedSha =
          typeof params.expected_sha256 === "string" ? params.expected_sha256 : undefined;
        const expectedCellRevisions =
          isRecord(params.expected_cell_revisions) &&
          Object.keys(params.expected_cell_revisions).length > 0
            ? params.expected_cell_revisions
            : undefined;
        if (!expectedSha && !expectedCellRevisions) {
          const current = notebookDocument(
            await requestJson(
              `/api/notebooks/document?${documentQuery(cwd, params.path, false)}`,
              {
                headers: ctx?.sandboxGrant
                  ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant }
                  : {},
              },
              signal,
            ),
          );
          expectedSha = current.sha256;
        }
        const body = {
          path: params.path,
          ...(expectedSha ? { expected_sha256: expectedSha } : {}),
          ...(expectedCellRevisions ? { expected_cell_revisions: expectedCellRevisions } : {}),
          operations: params.operations,
          ...(sessionId(ctx) ? { session_id: sessionId(ctx) } : {}),
        };
        const result = await requestJson<Record<string, unknown>>(
          `/api/notebooks/edit?cwd=${encodeURIComponent(cwd)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
          signal,
        );
        const changed = Array.isArray(result.changed_cell_ids)
          ? result.changed_cell_ids.map(text)
          : [];
        const stale = Array.isArray(result.stale_cell_ids) ? result.stale_cell_ids.map(text) : [];
        const inserted = Array.isArray(result.inserted_cell_ids)
          ? result.inserted_cell_ids.map(text)
          : [];
        const deleted = Array.isArray(result.deleted_cell_ids)
          ? result.deleted_cell_ids.map(text)
          : [];
        return buildToolResult(
          `Edited ${text(result.path || params.path)}: ${changed.join(", ")}. New revision: ${text(result.sha256)}${inserted.length ? `\nInserted: ${inserted.join(", ")}` : ""}${deleted.length ? `\nDeleted: ${deleted.join(", ")}` : ""}${stale.length ? `\nCleared stale outputs: ${stale.join(", ")}` : ""}`,
          {
            ...result,
            ...(expectedSha ? { expected_sha256: expectedSha } : {}),
            ...(expectedCellRevisions ? { expected_cell_revisions: expectedCellRevisions } : {}),
          },
        );
      } catch (error) {
        return errorToolResult(error);
      }
    },
  },
  {
    name: "notebook_run",
    label: "Run Notebook Cells",
    description:
      "Execute selected code cells in order through the persistent Node-owned kernel, persist bounded outputs back to the .ipynb, and return execution evidence.",
    promptSnippet: "Run selected notebook code cells in order through the persistent kernel",
    promptGuidelines: [
      "Pass cell_ids in the intended execution order; use continue_on_error only when later cells are independent of a failure.",
      "Use clean_kernel when the run must start from a fresh namespace; otherwise the existing kernel state is intentionally reused.",
      "Execution count, stdout/stderr, result MIME data, and errors are written back after each cell; reread the notebook if output persistence reports a revision conflict.",
    ],
    parameters: NOTEBOOK_RUN_SCHEMA,
    execute(params, ctx) {
      return runNotebookCells("notebook_run", params, ctx.signal, ctx.onUpdate, ctx);
    },
  },
];

/** Share the kernel and the whole notebook transaction across worker and server runs. */
export async function runWorkspaceNotebookCells(...args: Parameters<typeof runNotebookCells>) {
  const [id, params, signal, onUpdate, ctx, request] = args;
  const owner = sessionId(ctx);
  if (!owner || !isRecord(params) || typeof params.path !== "string")
    return runNotebookCells(...args);
  try {
    signal?.throwIfAborted();
    const cwd = await realpath(workspaceCwd(ctx));
    const path = await realpath(resolve(cwd, params.path));
    const pathKey = createHash("sha256").update(path).digest("hex");
    const kernelInstanceId = `notebook-${createHash("sha256")
      .update(JSON.stringify([owner, path]))
      .digest("hex")}`;
    // Serialize reads, clean-kernel and output persistence as one run, including
    // runs from other conversations using the same notebook file.
    const unlock = await acquireFileLock(workspaceFile(cwd, `notebook-runs/${pathKey}.json`), {
      sleep: (ms) => delay(ms, undefined, { signal }),
    });
    try {
      signal?.throwIfAborted();
      return await runNotebookCells(
        id,
        params,
        signal,
        onUpdate,
        { ...ctx, kernelInstanceId: ctx.sharedSessionKernel ? undefined : kernelInstanceId },
        request,
      );
    } finally {
      await unlock();
    }
  } catch (error) {
    return errorToolResult(error);
  }
}

export async function runNotebookCells(
  _toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
  _onUpdate: unknown,
  ctx: {
    cwd?: string;
    sessionId?: string;
    operationId?: string;
    sandboxGrant?: string;
    kernelInstanceId?: string;
    observeWorkspaceChanges?: boolean;
    sharedSessionKernel?: boolean;
    onBatchReady?: () => void;
    onCell?: (
      result: Record<string, unknown>,
      progress: { current: number; total: number },
    ) => Promise<void>;
  },
  request: typeof requestJson = requestJson,
) {
  let batchId: string | undefined;
  const cwd = workspaceCwd(ctx);
  try {
    if (
      !isRecord(params) ||
      typeof params.path !== "string" ||
      !Array.isArray(params.cell_ids) ||
      params.cell_ids.length === 0
    )
      throw new Error("path and at least one cell_id are required");
    const notebook = notebookDocument(
      await request(
        `/api/notebooks/document?${documentQuery(cwd, params.path, false)}`,
        {
          headers: ctx?.sandboxGrant ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant } : {},
        },
        signal,
      ),
    );
    const requestedIds = params.cell_ids.map(text);
    const byId = new Map(notebook.document.cells.map((cell) => [text(cell.id), cell]));
    const cells = requestedIds.map((id) => {
      const cell = byId.get(id);
      if (!cell) throw new Error(`Notebook cell not found: ${id}`);
      if (text(cell.cell_type) !== "code")
        throw new Error(`Notebook cell ${id} is ${text(cell.cell_type)}, not code`);
      return cell;
    });
    const language = notebookLanguage(notebook.document);
    const notebookId = stableNotebookId(notebook.path);
    const batch = await request<{ batch_id: string; environment_revision_id?: string }>(
      `/api/kernels/batches?cwd=${encodeURIComponent(cwd)}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(ctx.sandboxGrant ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant } : {}),
        },
        body: JSON.stringify({
          language,
          notebook_id: notebookId,
          session_id: sessionId(ctx),
          kernel_instance_id: ctx.kernelInstanceId,
          clean_kernel: params.clean_kernel === true,
        }),
      },
      signal,
    );
    if (!batch.batch_id) throw new Error("Control plane returned no Notebook batch ID");
    batchId = batch.batch_id;
    signal?.throwIfAborted();
    ctx.onBatchReady?.();
    const results: Record<string, unknown>[] = [];
    // The last cell counted is the value the settled row keeps, so the
    // returned details carry it for history and for a client that missed
    // the update.
    let lastProgress: Record<string, unknown> | undefined;
    let notebookRevision: string | undefined = notebook.sha256;
    let nextExecutionCount =
      params.clean_kernel === true
        ? 1
        : Math.max(
            0,
            ...notebook.document.cells.map((cell) =>
              typeof cell.execution_count === "number" && Number.isInteger(cell.execution_count)
                ? cell.execution_count
                : 0,
            ),
          ) + 1;
    for (const [index, cell] of cells.entries()) {
      signal?.throwIfAborted();
      if (ctx.kernelInstanceId && index > 0 && notebookRevision) {
        const latest = notebookDocument(
          await request(
            `/api/notebooks/document?${documentQuery(cwd, params.path, false)}`,
            { headers: ctx.sandboxGrant ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant } : {} },
            signal,
          ),
        );
        if (latest.sha256 !== notebookRevision) throw new Error("Notebook changed between cells");
      }
      const cellId = requestedIds[index]!;
      let result: Record<string, unknown>;
      let batchRejected = false;
      try {
        result = await request<Record<string, unknown>>(
          `/api/kernels/execute?cwd=${encodeURIComponent(cwd)}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(ctx?.sandboxGrant ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant } : {}),
            },
            body: JSON.stringify({
              language,
              code: sourceText(cell.source),
              notebook_id: notebookId,
              kernel_instance_id: ctx.kernelInstanceId,
              batch_id: batchId,
              environment_revision_id: batch.environment_revision_id,
              observe_workspace_changes: ctx.observeWorkspaceChanges,
              source: "agent",
              notebook_path: notebook.path,
              cell_id: cellId,
              result_artifact: index === cells.length - 1 ? params.result_artifact : undefined,
              timeout_seconds:
                typeof params.timeout_seconds === "number" ? params.timeout_seconds : 120,
              ...(sessionId(ctx) ? { session_id: sessionId(ctx) } : {}),
              ...(ctx.operationId ? { operation_id: ctx.operationId } : {}),
            }),
          },
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        batchRejected = (error as { status?: number }).status === 409;
        const rawPayload = (error as Error & { payload?: unknown }).payload;
        const payload = isRecord(rawPayload) ? rawPayload : {};
        result = {
          ok: false,
          status: (error as Error & { status?: number }).status === 504 ? "timed_out" : "failed",
          error: error instanceof Error ? error.message : String(error),
          ...(typeof payload.execution_id === "string"
            ? { execution_id: payload.execution_id }
            : {}),
          interrupted: false,
          mime: {},
        };
      }
      signal?.throwIfAborted();
      let execution = result;
      const executionId = typeof result.execution_id === "string" ? result.execution_id : undefined;
      if (executionId) {
        try {
          execution = await request<Record<string, unknown>>(
            `/api/executions/${encodeURIComponent(executionId)}?cwd=${encodeURIComponent(cwd)}`,
            {},
            signal,
          );
        } catch {
          /* The kernel response remains useful if the record read races persistence. */
        }
      }
      const combined = { ...result, execution };
      const executionCount = nextExecutionCount;
      nextExecutionCount += 1;
      let outputPersistenceError: string | undefined;
      if (notebookRevision && !batchRejected) {
        try {
          const persisted: Record<string, unknown> = await request<Record<string, unknown>>(
            `/api/notebooks/output?cwd=${encodeURIComponent(cwd)}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(ctx?.sandboxGrant ? { "x-pi-science-sandbox-grant": ctx.sandboxGrant } : {}),
              },
              body: JSON.stringify({
                path: notebook.path,
                expected_sha256: notebookRevision,
                cell_id: cellId,
                execution_count: executionCount,
                outputs: notebookExecutionOutputs(result, executionCount),
                execution_id: executionId,
                ...(sessionId(ctx) ? { session_id: sessionId(ctx) } : {}),
              }),
            },
            signal,
          );
          if (typeof persisted.sha256 !== "string" || !persisted.sha256)
            throw new Error("Control plane returned no notebook revision after output update");
          notebookRevision = persisted.sha256;
        } catch (error) {
          outputPersistenceError = error instanceof Error ? error.message : String(error);
          notebookRevision = undefined;
        }
      }
      const cellResult = {
        ...combined,
        cell_id: cellId,
        execution_count: executionCount,
        notebook_output_persisted: !batchRejected && !outputPersistenceError,
        ...(outputPersistenceError
          ? { notebook_output_persistence_error: outputPersistenceError }
          : {}),
      };
      const progress: Record<string, unknown> = {
        version: 1,
        scopeId: "notebook-cells:1",
        scopeLabel: "Running notebook cells",
        current: index + 1,
        total: cells.length,
        unit: "cells",
        totalKind: "fixed",
      };
      lastProgress = progress;
      if (ctx?.onCell) {
        await ctx.onCell(cellResult, { current: index + 1, total: cells.length });
        // The background execution record already owns the evidence. Keep only
        // bounded text here so large per-cell MIME payloads can be released.
        results.push({
          cell_id: cellId,
          status: result.status,
          ok: result.ok,
          execution_id: executionId,
          stdout: truncate(text(result.stdout), MAX_OUTPUT_CHARS),
          stderr: truncate(text(result.stderr), MAX_OUTPUT_CHARS),
          notebook_output_persistence_error: outputPersistenceError,
        });
      } else {
        if (isRecord(execution.result)) {
          const { workspace_changes_observed: _observed, ...result } = execution.result;
          execution = { ...execution, result };
        }
        results.push({ ...cellResult, execution });
      }
      if (typeof _onUpdate === "function") _onUpdate({ content: [], details: { progress } });
      if (batchRejected || outputPersistenceError) break;
      if (executionFailed(combined) && params.continue_on_error !== true) break;
    }
    const persistenceWarning = results.find(
      (result) => typeof result.notebook_output_persistence_error === "string",
    );
    const message = [
      `Ran ${results.length}/${cells.length} cell(s) in ${notebook.path}.`,
      ...results.map((result) => executionText(result, text(result.cell_id))),
      ...(persistenceWarning
        ? [
            `Notebook output was not fully persisted: ${text(persistenceWarning.notebook_output_persistence_error)}`,
          ]
        : []),
    ].join("\n\n");
    return buildToolResult(message, {
      path: notebook.path,
      notebook_id: notebookId,
      language,
      ...(notebookRevision ? { notebook_revision: notebookRevision } : {}),
      ...(lastProgress ? { progress: lastProgress } : {}),
      results,
      ...(results.some(
        (result) =>
          result.status === "timed_out" ||
          (isRecord(result.execution) && result.execution.status === "timed_out"),
      )
        ? { execution_task_status: "timed_out" }
        : persistenceWarning || results.some(executionFailed)
          ? { execution_task_status: "failed" }
          : {}),
    });
  } catch (error) {
    return errorToolResult(error);
  } finally {
    if (batchId) {
      await request(
        `/api/kernels/batches/${encodeURIComponent(batchId)}?cwd=${encodeURIComponent(cwd)}`,
        { method: "DELETE" },
        AbortSignal.timeout(5_000),
      ).catch((error: unknown) => console.warn("Could not release Notebook batch", batchId, error));
    }
  }
}
