import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, rename, unlink, writeFile, open } from "node:fs/promises";
import { relative, sep, dirname } from "node:path";
import { resolveWorkspaceFile } from "../../security/workspace-security.js";
import { withFileWriteLock } from "../../storage/persistence.js";
import { beginWorkspaceExecution } from "../artifacts/workspace-execution-capture.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import {
  applyNotebookEdits,
  applyNotebookExecutionOutput,
  normalizeNotebookDocument,
  notebookCellSha256,
  notebookSha256,
  notebookSourceText,
  parseNotebookDocument,
  serializeNotebookDocument,
  type NotebookCellDocument,
  type NotebookEditOperation,
  type NotebookExecutionOutput,
  type NotebookDocument,
} from "./notebook-document.js";

const MAX_NOTEBOOK_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_PREVIEW_CHARS = 16 * 1024;
const MAX_BINARY_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_OUTPUTS_PER_CELL = 20;

function relativeNotebookPath(root: string, target: string): string {
  return relative(root, target).split(sep).join("/");
}

function truncateOutput(value: string): string {
  return value.length <= MAX_OUTPUT_PREVIEW_CHARS
    ? value
    : `${value.slice(0, MAX_OUTPUT_PREVIEW_CHARS)}\n… [truncated]`;
}

function boundedOutputValue(key: string, value: unknown): string | undefined {
  const text = notebookSourceText(value);
  if (key.startsWith("image/")) return text.length <= MAX_BINARY_OUTPUT_CHARS ? text : undefined;
  return truncateOutput(text);
}

function boundedNotebookOutput(output: unknown): unknown {
  if (typeof output !== "object" || output === null || Array.isArray(output))
    return typeof output === "string" ? truncateOutput(output) : output;
  const bounded = { ...(output as Record<string, unknown>) };
  if (bounded.text !== undefined) bounded.text = truncateOutput(notebookSourceText(bounded.text));
  if (Array.isArray(bounded.traceback))
    bounded.traceback = [truncateOutput(bounded.traceback.map(String).join("\n"))];
  if (bounded.data && typeof bounded.data === "object" && !Array.isArray(bounded.data)) {
    bounded.data = Object.fromEntries(
      Object.entries(bounded.data as Record<string, unknown>)
        .map(([key, value]) => [key, boundedOutputValue(key, value)] as const)
        .filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  }
  return bounded;
}

export function boundedNotebookOutputs(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("outputs must be an array");
  return value.slice(0, MAX_OUTPUTS_PER_CELL).map(boundedNotebookOutput);
}

export function responseDocument(
  document: NotebookDocument,
  includeOutputs: boolean,
): NotebookDocument {
  return {
    ...document,
    cells: document.cells.map((cell) => {
      const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
      const responseCell: NotebookCellDocument = {
        ...cell,
        cell_revision: notebookCellSha256(cell),
        output_count: outputs.length,
      };
      if (includeOutputs)
        responseCell.outputs = outputs.slice(0, MAX_OUTPUTS_PER_CELL).map(boundedNotebookOutput);
      else delete responseCell.outputs;
      return responseCell;
    }),
  };
}

/** Candidate notebook files are top-level regular files under immutable input/work roots.
 * No-follow opens prevent an idle untrusted kernel from swapping a file for a link. */
function assertCandidateNotebookPath(
  target: string,
  policy: SandboxPolicy | undefined,
  write: boolean,
): void {
  if (!policy || policy.scope === "workspace") return;
  if (!(write ? policy.writePaths : policy.readPaths).includes(dirname(target)))
    throw new Error("Notebook path escapes the assigned candidate top-level input/work");
}
async function readNotebookFile(target: string, policy?: SandboxPolicy) {
  const file = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || (policy && policy.scope !== "workspace" && metadata.nlink !== 1))
      throw new Error("Notebook requires a single-link regular file");
    if (metadata.size > MAX_NOTEBOOK_BYTES)
      throw new Error(`Notebook is too large to read (${metadata.size} bytes)`);
    const bytes = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    return { metadata, raw: bytes.subarray(0, offset).toString("utf8") };
  } finally {
    await file.close();
  }
}

export async function readNotebook(
  root: string,
  requestedPath: string,
  policy?: SandboxPolicy,
): Promise<{
  target: string;
  path: string;
  raw: string;
  document: NotebookDocument;
  sha256: string;
}> {
  const target = await resolveWorkspaceFile(root, requestedPath);
  assertCandidateNotebookPath(target, policy, false);
  const { raw } = await readNotebookFile(target, policy);
  const path = relativeNotebookPath(root, target);
  const document = normalizeNotebookDocument(parseNotebookDocument(raw), path);
  return { target, path, raw, document, sha256: notebookSha256(raw) };
}

export class NotebookRevisionConflict extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super("Notebook changed since it was read");
    this.name = "NotebookRevisionConflict";
  }
}

export class NotebookCellRevisionConflict extends Error {
  constructor(
    readonly expected: Record<string, string>,
    readonly actual: Record<string, string | null>,
  ) {
    super("One or more notebook cells changed since they were read");
    this.name = "NotebookCellRevisionConflict";
  }
}

function assertCellRevisions(document: NotebookDocument, expected: Record<string, string>): void {
  const actual: Record<string, string | null> = {};
  for (const cellId of Object.keys(expected)) {
    const cell = document.cells.find((candidate) => candidate.id === cellId);
    actual[cellId] = cell ? notebookCellSha256(cell) : null;
  }
  if (Object.entries(actual).some(([cellId, revision]) => revision !== expected[cellId])) {
    throw new NotebookCellRevisionConflict(expected, actual);
  }
}

function assertCellRevisionCoverage(
  document: NotebookDocument,
  operations: NotebookEditOperation[],
  expected: Record<string, string>,
): void {
  const existing = new Set(
    document.cells.map((cell) => cell.id).filter((id): id is string => typeof id === "string"),
  );
  const required = new Set<string>();
  for (const operation of operations) {
    if (operation.action === "insert_cell") {
      if (operation.before_cell_id) required.add(operation.before_cell_id);
    } else {
      required.add(operation.cell_id);
    }
  }
  const missing = [...required].filter(
    (cellId) => existing.has(cellId) && expected[cellId] === undefined,
  );
  if (missing.length > 0)
    throw new Error(`expected_cell_revisions must include edited cell(s): ${missing.join(", ")}`);
}

async function writeNotebookAtomically(
  target: string,
  content: string,
  mode?: number,
): Promise<void> {
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    if (mode !== undefined) await chmod(temporary, mode);
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function updateNotebook<T extends { document: NotebookDocument }>(
  root: string,
  path: string,
  policy: SandboxPolicy | undefined,
  expectedSha: string | undefined,
  apply: (document: NotebookDocument) => T,
) {
  const target = await resolveWorkspaceFile(root, path);
  assertCandidateNotebookPath(target, policy, true);
  return withFileWriteLock(target, async () => {
    const { metadata, raw } = await readNotebookFile(target, policy);
    const actualSha = notebookSha256(raw);
    if (expectedSha && expectedSha.toLowerCase() !== actualSha)
      throw new NotebookRevisionConflict(expectedSha, actualSha);
    const path = relativeNotebookPath(root, target);
    const applied = apply(normalizeNotebookDocument(parseNotebookDocument(raw), path));
    const serialized = serializeNotebookDocument(applied.document);
    // Output persistence is a separate HTTP call after kernel execution.
    // Register the document write so overlapping Bash cannot claim it.
    const activity = await beginWorkspaceExecution(root);
    try {
      await writeNotebookAtomically(target, serialized, metadata.mode & 0o7777);
    } finally {
      await activity.close();
    }
    return { ...applied, path, sha256: notebookSha256(serialized), serialized };
  });
}

export function editNotebook(
  root: string,
  path: string,
  policy: SandboxPolicy | undefined,
  expectedSha: string | undefined,
  operations: NotebookEditOperation[],
  expectedCellRevisions: Record<string, string> | undefined,
) {
  return updateNotebook(root, path, policy, expectedSha, (document) => {
    if (expectedCellRevisions) {
      assertCellRevisionCoverage(document, operations, expectedCellRevisions);
      assertCellRevisions(document, expectedCellRevisions);
    }
    return applyNotebookEdits(document, operations);
  });
}

export function writeNotebookOutput(
  root: string,
  path: string,
  policy: SandboxPolicy | undefined,
  expectedSha: string,
  output: NotebookExecutionOutput,
) {
  return updateNotebook(root, path, policy, expectedSha, (document) => ({
    document: applyNotebookExecutionOutput(document, output),
  }));
}
