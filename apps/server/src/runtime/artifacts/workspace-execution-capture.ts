import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { z } from "zod";
import { withFileWriteLock, workspaceFile, writeJsonAtomic } from "../../storage/persistence.js";
import { sandboxArtifactCapture } from "../sandbox/artifacts.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import {
  publishWorkspaceArtifactsDetailed,
  type PublishWorkspaceArtifactOptions,
} from "./workspace-artifact-publisher.js";

const activitySchema = z.object({
  latest: z.string(),
  active: z.array(z.string()),
});

async function readActivity(path: string) {
  try {
    return activitySchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { latest: "", active: [] };
  }
}

/**
 * Bash workers, jobs and kernel requests may run concurrently. Each registers
 * before its first snapshot or write. Publication can claim a diff only for a
 * run that was alone at admission and whose interval was never overlapped.
 * Hold the same lock while freezing bytes so another run cannot start in the
 * gap between proving exclusivity and capturing an immutable artifact.
 */
export async function beginWorkspaceExecution(cwd: string) {
  const path = workspaceFile(await realpath(cwd), "workspace-execution-capture.json");
  const id = randomUUID();
  const beganAlone = await withFileWriteLock(path, async () => {
    const state = await readActivity(path);
    await writeJsonAtomic(path, { latest: id, active: [...state.active, id] });
    return state.active.length === 0;
  });

  let closed = false;
  return {
    async capture(
      policy: SandboxPolicy,
      paths: string[],
      options: PublishWorkspaceArtifactOptions,
    ) {
      if (!beganAlone || !paths.length)
        return { files: { written: [] }, artifacts: [], failures: [] };
      return withFileWriteLock(path, async () => {
        const state = await readActivity(path);
        if (state.latest !== id || state.active.length !== 1 || state.active[0] !== id)
          return { files: { written: [] }, artifacts: [], failures: [] };

        const published = await publishWorkspaceArtifactsDetailed(cwd, paths, {
          ...options,
          ...(policy.mode === "required"
            ? { captureFile: sandboxArtifactCapture(cwd, policy) }
            : {}),
        });
        return {
          files: {
            written: published.artifacts.map(({ path, sha256, artifact_id, version }) => ({
              path,
              sha256,
              artifact_id,
              artifact_version: version,
              detection: "snapshot" as const,
            })),
          },
          artifacts: published.artifacts.map(({ artifact_id, version }) => ({
            artifact_id,
            version,
            relation: "output" as const,
          })),
          failures: published.failures,
        };
      });
    },
    async close() {
      if (closed) return;
      await withFileWriteLock(path, async () => {
        const state = await readActivity(path);
        if (state.active.includes(id))
          await writeJsonAtomic(path, {
            ...state,
            active: state.active.filter((entry) => entry !== id),
          });
      });
      closed = true;
    },
  };
}
