import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { relative } from "node:path";
import {
  appendJsonLineUnlocked,
  readJsonLines,
  withFileWriteLock,
  workspaceFile,
} from "../../storage/persistence.js";
import { resolveWorkspaceFile, validateWorkspaceCwd } from "../../security/workspace-security.js";
import { persistArtifactBytes, persistArtifactFile } from "./artifact-content-store.js";
import { previewKind, previewMime } from "./workspace-artifact-snapshot.js";

const MAX_PUBLISH_BYTES = 2 * 1024 * 1024 * 1024;

interface ArtifactManifest {
  artifact_id: string;
  version: number;
  path: string;
  kind: string;
  mime: string;
  size: number;
  sha256: string;
  published_at: string;
  producer?: Record<string, unknown>;
  inputs?: unknown[];
  environment?: Record<string, unknown>;
  verification?: Record<string, unknown>;
}

export interface PublishedWorkspaceArtifact {
  artifact_id: string;
  version: number;
  path: string;
  sha256: string;
  size: number;
}

export interface PublishWorkspaceArtifactOptions {
  tool: string;
  executionId?: string;
  sessionId?: string | null;
  source?: string;
  notebookPath?: string | null;
  cellId?: string | null;
  onFailure?: (failure: WorkspaceArtifactPublishFailure) => void;
  /** Trusted execution adapters may capture an already-authorized, stable file handle. */
  captureFile?: (target: string) => Promise<{ sha256: string; size: number }>;
  /** Input files the produced version was derived from, frozen into the manifest
   *  as minimal evidence. Hashes are optional; a path alone still records lineage. */
  inputs?: Array<{ path: string; sha256?: string }>;
  /** Environment summary (language, environment revision, kernel identity) frozen
   *  into the manifest so the version stays interpretable after the run is gone. */
  environment?: Record<string, unknown>;
}

export interface WorkspaceArtifactPublishFailure {
  path: string;
  error: string;
  code?: string;
}

export interface DetailedWorkspaceArtifactPublishResult {
  artifacts: PublishedWorkspaceArtifact[];
  failures: WorkspaceArtifactPublishFailure[];
}

export class WorkspaceArtifactPublishError extends Error {
  constructor(readonly failures: WorkspaceArtifactPublishFailure[]) {
    super(
      `Failed to publish ${failures.length} workspace artifact${failures.length === 1 ? "" : "s"}`,
    );
    this.name = "WorkspaceArtifactPublishError";
  }
}

async function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > MAX_PUBLISH_BYTES) throw new Error("artifact is too large to publish");
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), size };
}

/**
 * Publishes files discovered as execution outputs and returns the exact
 * artifact versions that can be attached to the execution record. Existing
 * content hashes are reused, so retrying an execution does not create a fake
 * new artifact version.
 */
export async function publishWorkspaceArtifacts(
  cwd: string,
  paths: string[],
  options: PublishWorkspaceArtifactOptions,
): Promise<PublishedWorkspaceArtifact[]> {
  const result = await publishWorkspaceArtifactsDetailed(cwd, paths, options);
  if (result.failures.length > 0) throw new WorkspaceArtifactPublishError(result.failures);
  return result.artifacts;
}

/**
 * Publishes a batch while retaining non-fatal failures for callers that can
 * record a warning alongside an otherwise successful execution. A file that
 * disappeared between the workspace snapshot and publication is the only
 * expected skip; all other failures are returned to the caller.
 */
export async function publishWorkspaceArtifactsDetailed(
  cwd: string,
  paths: string[],
  options: PublishWorkspaceArtifactOptions,
): Promise<DetailedWorkspaceArtifactPublishResult> {
  const published: PublishedWorkspaceArtifact[] = [];
  const failures: WorkspaceArtifactPublishFailure[] = [];
  for (const path of [...new Set(paths)]) {
    let artifact: PublishedWorkspaceArtifact | null;
    try {
      artifact = await publishWorkspaceArtifact(cwd, path, options);
    } catch (error) {
      const failure: WorkspaceArtifactPublishFailure = {
        path,
        error: error instanceof Error ? error.message : String(error),
        ...((error as NodeJS.ErrnoException)?.code
          ? { code: (error as NodeJS.ErrnoException).code }
          : {}),
      };
      failures.push(failure);
      options.onFailure?.(failure);
      continue;
    }
    if (artifact) published.push(artifact);
  }
  return { artifacts: published, failures };
}

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function publishWorkspaceArtifact(
  cwd: string,
  requestedPath: string,
  options: PublishWorkspaceArtifactOptions,
): Promise<PublishedWorkspaceArtifact | null> {
  const workspace = await validateWorkspaceCwd(cwd);
  const target = await resolveWorkspaceFile(workspace, requestedPath);

  let metadata;
  try {
    metadata = await stat(target);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
  if (!metadata.isFile()) return null;

  let digest: { sha256: string; size: number };
  try {
    digest = options.captureFile ? await options.captureFile(target) : await hashFile(target);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }

  const path = relative(workspace, target).replaceAll("\\", "/");
  // Capture the exact bytes addressed by the manifest hash before publishing
  // metadata. If the file changes between hashing and capture, fail rather
  // than creating a version whose historical preview points at other bytes.
  if (!options.captureFile) await persistArtifactFile(workspace, target, digest.sha256);
  return publishArtifactVersion(workspace, path, digest, options);
}

export const executionArtifactNamePattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";

/** Publish text received from this execution, without reading a mutable workspace file. */
export async function publishExecutionOutput(
  cwd: string,
  name: string,
  text: string,
  options: PublishWorkspaceArtifactOptions & { executionId: string },
) {
  if (!new RegExp(executionArtifactNamePattern).test(name))
    throw new Error("Invalid artifact filename");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > 8 * 1024 * 1024)
    throw new Error("Execution output exceeds the artifact limit");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const workspace = await validateWorkspaceCwd(cwd);
  await persistArtifactBytes(workspace, sha256, bytes);
  const result = await publishArtifactVersion(
    workspace,
    `execution-outputs/${options.executionId}/${name}`,
    { sha256, size: bytes.length },
    options,
  );
  return { artifact_id: result.artifact_id, version: result.version, relation: "output" as const };
}

async function publishArtifactVersion(
  cwd: string,
  path: string,
  digest: { sha256: string; size: number },
  options: PublishWorkspaceArtifactOptions,
): Promise<PublishedWorkspaceArtifact> {
  const artifactId = createHash("sha256").update(`${cwd}:${path}`).digest("hex").slice(0, 24);
  return withFileWriteLock(workspaceFile(cwd, "artifacts.jsonl"), async () => {
    const artifacts = await readJsonLines<ArtifactManifest>(workspaceFile(cwd, "artifacts.jsonl"));
    const previous = artifacts.filter((item) => item.artifact_id === artifactId).at(-1);
    if (previous?.sha256 === digest.sha256) {
      return {
        artifact_id: previous.artifact_id,
        version: previous.version,
        path: previous.path,
        sha256: previous.sha256,
        size: previous.size,
      };
    }

    const version = (previous?.version ?? 0) + 1;
    const contentType = previewMime(path);
    const publishedAt = new Date().toISOString();
    const producer = {
      tool: options.tool,
      ...(options.sessionId ? { session_id: options.sessionId } : {}),
      ...(options.executionId ? { execution_id: options.executionId } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.notebookPath ? { notebook_path: options.notebookPath } : {}),
      ...(options.cellId ? { cell_id: options.cellId } : {}),
    };
    const artifact: ArtifactManifest = {
      artifact_id: artifactId,
      version,
      path,
      kind: previewKind(path),
      mime: contentType,
      size: digest.size,
      sha256: digest.sha256,
      published_at: publishedAt,
      producer,
      inputs: (options.inputs ?? [])
        .slice(0, 50)
        .map((input) => ({
          path: String(input.path ?? ""),
          ...(input.sha256 ? { sha256: String(input.sha256) } : {}),
        }))
        .filter((input) => input.path),
      environment: options.environment ?? {},
      verification: {
        status: "passed",
        checks: { exists: true, readable: true, size: digest.size, sha256: digest.sha256 },
        checked_at: publishedAt,
      },
    };
    await appendJsonLineUnlocked(workspaceFile(cwd, "artifacts.jsonl"), artifact);
    await recordArtifactProvenance(cwd, artifact, options);
    return {
      artifact_id: artifact.artifact_id,
      version: artifact.version,
      path: artifact.path,
      sha256: artifact.sha256,
      size: artifact.size,
    };
  });
}

async function recordArtifactProvenance(
  cwd: string,
  artifact: ArtifactManifest,
  options: PublishWorkspaceArtifactOptions,
): Promise<void> {
  const provenancePath = workspaceFile(cwd, "provenance.jsonl");
  await withFileWriteLock(provenancePath, async () => {
    const records = await readJsonLines<Record<string, unknown>>(provenancePath);
    const version =
      records
        .filter((record) => record.path === artifact.path)
        .reduce((max, record) => Math.max(max, Number(record.version ?? 0)), 0) + 1;
    const content = `artifact:${artifact.artifact_id}:${artifact.version}:${artifact.sha256}`;
    await appendJsonLineUnlocked(provenancePath, {
      path: artifact.path,
      version,
      ts: Date.now() / 1000,
      tool: options.tool,
      sessionId: options.sessionId ?? "",
      ...(options.executionId ? { executionId: options.executionId } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.notebookPath ? { notebookPath: options.notebookPath } : {}),
      ...(options.cellId ? { cellId: options.cellId } : {}),
      content,
      contentHash: createHash("sha256").update(content).digest("hex").slice(0, 16),
      artifactId: artifact.artifact_id,
      artifactVersion: artifact.version,
      artifactHash: artifact.sha256,
    });
  });
}
