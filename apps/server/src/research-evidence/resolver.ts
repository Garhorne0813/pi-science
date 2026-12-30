import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { relative } from "node:path";
import type { SourceReference } from "@pi-science/contracts";
import { ApplicationError, type ApplicationErrorKind } from "../modules/application-error.js";
import { isArtifactSurfaceablePath } from "../runtime/artifacts/artifact-surface-policy.js";
import type { AgentSessionRepository } from "../runtime/agent/agent-session-repository.js";
import type { ExecutionRepository } from "../runtime/executions/execution-repository.js";
import { canonicalSource, refFromKey, snapshotIdOf } from "../runtime/citations/citation-source.js";
import {
  readFullTextSnapshot,
  readRecordedCitationSnapshot,
} from "../runtime/citations/citation-fulltext.js";
import { resolveWorkspaceFile } from "../security/workspace-security.js";
import { readJsonLines, workspaceFile } from "../storage/persistence.js";

export class EvidenceResolutionError extends ApplicationError {
  constructor(kind: ApplicationErrorKind, message: string, options?: ErrorOptions) {
    super(kind, `evidence_${kind}`, message, undefined, options);
  }
}
export class StaleEvidenceError extends EvidenceResolutionError {}

type ArtifactCatalogEntry = { artifact_id: string; version: number; sha256?: string };

async function readArtifactCatalog(cwd: string, strict: boolean): Promise<ArtifactCatalogEntry[]> {
  const path = workspaceFile(cwd, "artifacts.jsonl");
  if (!strict) return readJsonLines<ArtifactCatalogEntry>(path);
  try {
    // Evidence checks need the whole catalog to distinguish a missing version from a torn write.
    return (await readFile(path, "utf8"))
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as ArtifactCatalogEntry);
  } catch (error) {
    throw new EvidenceResolutionError("unavailable", "Artifact catalog could not be verified", {
      cause: error,
    });
  }
}

export type WorkspaceEvidenceReference = SourceReference & {
  kind: "message" | "session" | "run" | "artifact" | "file" | "citation";
};

interface EvidenceDependencies {
  sessions: Pick<AgentSessionRepository, "findPath" | "messages">;
  executions: Pick<ExecutionRepository, "get">;
}

interface EvidenceRequirements {
  sessionId?: string;
  restrictMessageSession?: boolean;
  requireUserMessage?: boolean;
  requirePinned: boolean;
}

/** Resolve a reference after the consumer has admitted its workspace and project. */
export async function resolveWorkspaceEvidence(
  cwd: string,
  reference: WorkspaceEvidenceReference,
  { sessions, executions }: EvidenceDependencies,
  { sessionId, restrictMessageSession, requireUserMessage, requirePinned }: EvidenceRequirements,
): Promise<WorkspaceEvidenceReference> {
  const source = { ...reference };
  switch (source.kind) {
    case "message": {
      // Message locators are sessionId@messageId. Tools receive the current trusted session automatically.
      const split = source.locator.lastIndexOf("@");
      const sid = split >= 0 ? source.locator.slice(0, split) : sessionId;
      const id = split >= 0 ? source.locator.slice(split + 1) : source.locator;
      if (
        !sid ||
        !(await sessions.findPath(cwd, sid)) ||
        (restrictMessageSession && sid !== sessionId)
      )
        throw new EvidenceResolutionError(
          "invalid_input",
          "Message session outside authorized range",
        );
      const message = (await sessions.messages(cwd, sid)).find((m) => m.id === id);
      if (!message) throw new EvidenceResolutionError("invalid_input", "Message source not found");
      if (requireUserMessage && message.role !== "user")
        throw new StaleEvidenceError(
          "invalid_input",
          "user_stated evidence must refer to a user message",
        );
      source.locator = `${sid}@${id}`;
      break;
    }
    case "session":
      if (!(await sessions.findPath(cwd, source.locator)))
        throw new EvidenceResolutionError("invalid_input", "Session source not found");
      break;
    case "run":
      if (!(await executions.get(cwd, source.locator)))
        throw new EvidenceResolutionError("invalid_input", "Execution source not found");
      break;
    case "artifact": {
      const artifacts = await readArtifactCatalog(cwd, requirePinned);
      const a = artifacts.find(
        (a) => a.artifact_id === source.locator && String(a.version) === source.version,
      );
      if (!a)
        throw new StaleEvidenceError(
          "invalid_input",
          "Artifact source requires an existing version",
        );
      if (requirePinned && !source.digest)
        throw new StaleEvidenceError("conflict", "Artifact source requires a recorded digest");
      if (requirePinned && !a.sha256)
        throw new EvidenceResolutionError(
          "unavailable",
          "Artifact source digest could not be verified",
        );
      if (source.digest && source.digest !== a.sha256)
        throw new StaleEvidenceError("conflict", "Artifact source digest changed");
      source.digest = a.sha256;
      break;
    }
    case "citation": {
      const ref = refFromKey(source.locator);
      if (!ref)
        throw new EvidenceResolutionError(
          "invalid_input",
          "Citation source requires a DOI or arXiv key",
        );
      if (requirePinned && (!source.version || !source.digest))
        throw new StaleEvidenceError(
          "conflict",
          "Citation source requires a recorded version and digest",
        );
      let snapshot;
      try {
        snapshot = source.version
          ? await readRecordedCitationSnapshot(cwd, ref, source.version, true)
          : await readFullTextSnapshot(cwd, ref.kind, ref.id, ref.requested_version, true);
      } catch (cause) {
        throw new EvidenceResolutionError(
          "unavailable",
          "Citation snapshot could not be verified",
          {
            cause,
          },
        );
      }
      const version = snapshot && snapshotIdOf(snapshot);
      if (snapshot?.state !== "available" || !snapshot.content_sha256 || !version)
        throw new StaleEvidenceError(
          "invalid_input",
          "Citation full text is not available in this workspace",
        );
      if (source.digest && source.digest !== snapshot.content_sha256)
        throw new StaleEvidenceError("conflict", "Citation source digest changed");
      source.locator = canonicalSource(source.locator);
      source.version = version;
      source.digest = snapshot.content_sha256;
      break;
    }
    case "file": {
      const path = await resolveWorkspaceFile(cwd, source.locator);
      if (
        !isArtifactSurfaceablePath(source.locator) ||
        !isArtifactSurfaceablePath(relative(cwd, path))
      )
        throw new EvidenceResolutionError("forbidden", "Private file cannot be a memory source");
      const info = await stat(path).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR")
          throw new StaleEvidenceError("invalid_input", "Source file not found", {
            cause: error,
          });
        throw error;
      });
      if (!info.isFile() || info.size > 8 * 1024 * 1024)
        throw new StaleEvidenceError(
          "invalid_input",
          "Source file too large or no longer a regular file",
        );
      const digest = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
      if (source.digest && source.digest !== digest)
        throw new StaleEvidenceError("conflict", "File evidence changed; create a new revision");
      source.digest = digest;
      break;
    }
  }
  return source;
}
