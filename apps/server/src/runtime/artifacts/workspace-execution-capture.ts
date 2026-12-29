import type { ExecutionArtifactRef, ExecutionFileEvidence } from "@pi-science/contracts";
import { windowsProcessIdentity, windowsWriterMayBeAlive } from "./windows-workspace-writer.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { ownerProcessIdentity } from "../jobs/job-lease-manager.js";
import { z } from "zod";
import { withFileWriteLock, workspaceFile, writeJsonAtomic } from "../../storage/persistence.js";
import { sandboxArtifactCapture } from "../sandbox/artifacts.js";
import type { SandboxPolicy } from "../sandbox/policy.js";
import {
  publishWorkspaceArtifactsDetailed,
  type PublishWorkspaceArtifactOptions,
  type WorkspaceArtifactPublishFailure,
} from "./workspace-artifact-publisher.js";

const pidSchema = z
  .number()
  .int()
  .positive()
  .max(2 ** 31 - 1);
const ownerSchema = z.object({ pid: pidSchema, identity: z.string().nullable() });
const activityEntry = z.object({
  id: z.string(),
  family: z.string(),
  owner: ownerSchema.nullable(),
  windowsJob: z.boolean().optional(),
  writer: ownerSchema.extend({ group: z.boolean() }).optional(),
});
const activitySchema = z.object({
  latest: z.string(),
  boot: z.string().nullable().optional(),
  active: z.array(z.union([activityEntry, z.string()])),
});
type Entry = z.infer<typeof activityEntry>;
let owner: z.infer<typeof ownerSchema> | undefined;

function linuxBootId(): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return null;
  }
}
const boot = linuxBootId();

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
}

function processIdentity(pid: number): string | null {
  return process.platform === "win32"
    ? windowsProcessIdentity(pid)
    : (ownerProcessIdentity(pid, process.platform)?.value ?? null);
}

function ownerAlive(value: Entry["owner"]): boolean {
  if (!value || !processExists(value.pid)) return false;
  if (value.identity === null) return true;
  const current = value.pid === process.pid && owner ? owner.identity : processIdentity(value.pid);
  return current == null || current === value.identity;
}

function writerAlive(value: Entry["writer"]): boolean {
  if (!value || !processExists(value.group ? -value.pid : value.pid)) return false;
  if (value.identity !== null && processExists(value.pid)) {
    const current = processIdentity(value.pid);
    if (current && current !== value.identity) return false;
  }
  if (!value.group) return true;
  // A PID or group can remain visible after every writer has become a zombie.
  // If inspection fails, retain the fence.
  try {
    const processes = execFileSync("/bin/ps", ["-A", "-o", "pgid=,stat="], {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return processes
      .trim()
      .split("\n")
      .some((line) => {
        const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
        return !match || (Number(match[1]) === value.pid && !match[2]!.startsWith("Z"));
      });
  } catch {
    return true;
  }
}

async function readActivity(path: string) {
  try {
    const state = activitySchema.parse(JSON.parse(await readFile(path, "utf8")));
    if (boot && state.boot && boot !== state.boot) return { latest: "", active: [] as Entry[] };
    // UUID-only records were written by older versions with no recoverable lease.
    return {
      ...state,
      active: state.active.filter((entry): entry is Entry => typeof entry !== "string"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { latest: "", active: [] as Entry[] };
  }
}

/** Called by the trusted launcher before it hands control to workload code. */
export async function bindWorkspaceWriter(path: string, id: string, pid: number, group: boolean) {
  pidSchema.parse(pid);
  const writer = {
    pid,
    group,
    identity: processIdentity(pid),
  };
  await withFileWriteLock(path, async () => {
    const state = await readActivity(path);
    const entry = state.active.find((candidate) => candidate.id === id);
    if (!entry || !ownerAlive(entry.owner) || entry.writer)
      throw new Error("Workspace execution registration is no longer available");
    entry.writer = writer;
    await writeJsonAtomic(path, state);
  });
}

export interface WorkspaceActivityHandle {
  path: string;
  id: string;
}

export function workspaceWriterInvocation(handle: WorkspaceActivityHandle) {
  const source = import.meta.url.endsWith(".ts");
  return {
    node: process.execPath,
    loader: source ? import.meta.resolve("tsx") : "",
    entry: fileURLToPath(
      new URL(
        source ? "./workspace-writer-entry.ts" : "./workspace-writer-entry.js",
        import.meta.url,
      ),
    ),
    path: handle.path,
    id: handle.id,
  };
}

/** The POSIX launcher retains its process group through exec. No work starts
 * until the child has fenced that group against recovery by another worker. */
export function workspaceWriterGuard(handle: WorkspaceActivityHandle): string {
  const { node, loader, entry, path, id } = workspaceWriterInvocation(handle);
  const argv = [node, ...(loader ? ["--import", loader] : []), entry, path, id];
  const command = argv.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
  return `${command} "$$" || exit 125`;
}

/**
 * Bash workers, jobs and kernel requests may run concurrently. Each registers
 * before its first snapshot or write. Publication can claim a diff only for a
 * run that was alone at admission and whose interval was never overlapped.
 * Hold the same lock while freezing bytes so another run cannot start in the
 * gap between proving exclusivity and capturing an immutable artifact.
 */
function activityWriterAlive(entry: Entry) {
  return entry.windowsJob ? windowsWriterMayBeAlive(entry.id) : writerAlive(entry.writer);
}

export interface WorkspaceExecutionEvidence {
  files: { written: ExecutionFileEvidence[] };
  artifacts: ExecutionArtifactRef[];
  failures: WorkspaceArtifactPublishFailure[];
  attributionSkipped?: "concurrent_execution";
}

export async function beginWorkspaceExecution(
  cwd: string,
  parent?: WorkspaceActivityHandle,
  windowsJob = false,
) {
  const path = workspaceFile(await realpath(cwd), "workspace-execution-capture.json");
  const id = randomUUID();
  const currentOwner = (owner ??= {
    pid: process.pid,
    identity: processIdentity(process.pid),
  });
  const beganAlone = await withFileWriteLock(path, async () => {
    const state = await readActivity(path);
    const active = state.active.filter(
      (entry) => ownerAlive(entry.owner) || activityWriterAlive(entry),
    );
    const root = parent?.path === path ? active.find((entry) => entry.id === parent.id) : undefined;
    await writeJsonAtomic(path, {
      latest: root ? state.latest : id,
      boot,
      active: [
        ...active,
        {
          id,
          family: root?.family ?? id,
          owner: currentOwner,
          ...(windowsJob ? { windowsJob } : {}),
        },
      ],
    });
    return active.length === 0;
  });

  let closed = false;
  return {
    handle: { path, id },
    bindWriter: (pid: number, group: boolean) => bindWorkspaceWriter(path, id, pid, group),
    async capture(
      policy: SandboxPolicy,
      paths: string[],
      options: PublishWorkspaceArtifactOptions,
    ): Promise<WorkspaceExecutionEvidence> {
      const empty = { files: { written: [] }, artifacts: [], failures: [] };
      const skipped = { ...empty, attributionSkipped: "concurrent_execution" as const };
      if (!beganAlone) return skipped;
      return withFileWriteLock(path, async () => {
        const state = await readActivity(path);
        if (
          state.latest !== id ||
          state.active.some((entry) => entry.family !== id) ||
          !state.active.some((entry) => entry.id === id && !activityWriterAlive(entry))
        )
          return skipped;
        if (!paths.length) return empty;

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
        const entry = state.active.find((candidate) => candidate.id === id);
        if (!entry) return;
        const active = activityWriterAlive(entry)
          ? state.active.map((candidate) =>
              candidate === entry ? { ...entry, owner: null } : candidate,
            )
          : state.active.filter((candidate) => candidate.id !== id);
        await writeJsonAtomic(path, { ...state, active });
      });
      closed = true;
    },
  };
}
