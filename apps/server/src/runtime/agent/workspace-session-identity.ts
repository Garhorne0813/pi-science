import { pathIsInside } from "../../support/platform-utils.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  BACKGROUND_CONTEXT,
  type JsonlSessionRepo,
  type JsonlSessionMetadata,
  type NodeExecutionEnv,
} from "@earendil-works/pi-agent-core/node";

/** Use the filesystem's spelling, including Windows casing and directory aliases. */
export function workspaceIdentity(cwd: string): string {
  const path = resolve(cwd);
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Core lists then lstats entries before session creation too. A vanished
 * atomic-write temporary file is safe to retry; other failures propagate. */
export async function retrySessionDirectory<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Error) ||
        !/Failed to list sessions directory.*ENOENT:.*lstat ['"].*\.jsonl\.tmp['"]/.test(
          error.message,
        )
      )
        throw error;
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}

/** Scope the SDK's discovery to the current transcript format. */
export function useCurrentSessionHeaders(
  environment: NodeExecutionEnv,
  sessionsRoot: string,
): void {
  const readLines = environment.readTextLines.bind(environment);
  environment.readTextLines = async (path, options, context) => {
    const result = await readLines(path, options, context);
    if (!result.ok || options?.maxLines !== 1 || !pathIsInside(sessionsRoot, path)) return result;
    try {
      const header = JSON.parse(result.value[0] ?? "");
      if (header?.v === 4 && header.kind === "header" && header.storageVersion === 1) return result;
    } catch {
      // Ignore unreadable headers just as discovery ignores an empty transcript.
    }
    return { ...result, value: [] };
  };
}

/** Transcripts may retain the caller's original spelling from before canonicalization. */
export async function listWorkspaceSessions(
  repo: JsonlSessionRepo,
  cwd: string,
): Promise<JsonlSessionMetadata[]> {
  const identity = workspaceIdentity(cwd);
  return (await retrySessionDirectory(() => repo.list({}, BACKGROUND_CONTEXT))).filter(
    (item) => workspaceIdentity(item.cwd) === identity,
  );
}
