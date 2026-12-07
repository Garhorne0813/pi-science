import { pathIsInside } from "../../support/platform-utils.js";
import {
  BACKGROUND_CONTEXT,
  type JsonlSessionRepo,
  type JsonlSessionMetadata,
  type NodeExecutionEnv,
} from "@earendil-works/pi-agent-core/node";

import { workspaceIdentity } from "../../support/workspace-identity.js";
export { workspaceIdentity };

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
