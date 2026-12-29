import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import type { TSchema } from "typebox";
import { withTaskDescription } from "./task-description.js";
import registerNotebookTools from "../../shared/extensions/pi-science-notebook.js";
import { createHash } from "node:crypto";
import { realpath, lstat } from "node:fs/promises";
import { resolve, dirname, relative } from "node:path";
import { isWithin } from "../../sandbox/policy.js";
import { confinedKernelGrant, workerKernelGrant } from "../../sandbox/kernel-authorization.js";
import { executionGrantPolicy } from "../../sandbox/execution-grants.js";
import { type SandboxIdentity } from "./confined-read-tool.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import { resolveWorkspaceFile } from "../../../security/workspace-security.js";
import { acquireFileLock, workspaceFile } from "../../../storage/persistence.js";
import { approveLocalExecution } from "./local-execution-approval.js";

type LegacyNotebookTool = {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: TSchema;
  execute: (
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    context: { cwd: string; sessionId: string; sandboxGrant?: string; onBatchReady?: () => void },
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: unknown;
    isError?: boolean;
  }>;
};

/** Reuse the existing notebook API implementation with the shared Notebook implementation. */
export function notebookHarnessTools(
  cwd: string,
  sessionId: string,
  identity?: SandboxIdentity,
  interactions?: InteractionBridge,
  onExecutionReady?: (invocationId: string) => void,
): AgentHarnessTool<{ env: NodeExecutionEnv }>[] {
  const registered: LegacyNotebookTool[] = [];
  registerNotebookTools({ registerTool: (tool: LegacyNotebookTool) => registered.push(tool) });
  return registered.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: [tool.description, tool.promptSnippet, ...(tool.promptGuidelines ?? [])]
      .filter(Boolean)
      .join("\n"),
    parameters:
      tool.name === "notebook_run" ? withTaskDescription(tool.parameters) : tool.parameters,
    async execute(toolCallId, params, onUpdate, _context, invocation, context) {
      if (
        tool.name === "notebook_run" &&
        interactions &&
        !identity?.executionGrantId &&
        !identity?.candidateId &&
        !identity?.delegatedAgent &&
        identity?.executionScope !== "candidate" &&
        identity?.executionScope !== "confined"
      ) {
        onUpdate({ content: [], details: { approval: "waiting" } });
        try {
          if (
            !(await approveLocalExecution(
              interactions,
              cwd,
              sessionId,
              "notebook",
              JSON.stringify(params),
              toolCallId,
              context.abortSignal,
            ))
          )
            throw new Error("Notebook execution was declined");
        } finally {
          onUpdate({ content: [], details: { approval: "resolved" } });
        }
      }
      let sandboxGrant: string | undefined;
      if (
        identity?.executionGrantId ||
        identity?.candidateId ||
        identity?.executionScope === "candidate" ||
        identity?.executionScope === "confined"
      ) {
        if (!identity.executionGrantId)
          throw new Error(
            "Candidate notebook requires a bound candidate_id and server-bound execution grant",
          );
        const policy = await executionGrantPolicy(identity, undefined, tool.name);
        const path = resolve(cwd, String((params as { path?: unknown })?.path ?? ""));
        if (
          tool.name === "notebook_edit" ||
          !(tool.name === "notebook_read" ? policy.readPaths : policy.writePaths).some((root) =>
            isWithin(root, path),
          ) ||
          (await realpath(path)) !== path ||
          !(await lstat(path)).isFile()
        )
          throw new Error("Notebook path is outside the assigned candidate work/input");
        if (
          !(tool.name === "notebook_read" ? policy.readPaths : policy.writePaths).includes(
            dirname(path),
          )
        )
          throw new Error("Candidate notebooks must be top-level input/work files");
        sandboxGrant = await confinedKernelGrant(
          identity,
          invocation.operationId,
          process.env.PI_SCIENCE_INTERNAL_TOKEN,
        );
      } else if (
        (tool.name === "notebook_run" || tool.name === "notebook_edit") &&
        process.env.PI_SCIENCE_INTERNAL_TOKEN
      ) {
        sandboxGrant = await workerKernelGrant(
          identity ?? { cwd, sessionId },
          invocation.operationId,
          process.env.PI_SCIENCE_INTERNAL_TOKEN,
        );
      }
      const execute = async (input: unknown) => {
        const result = await tool.execute(toolCallId, input, context.abortSignal, onUpdate, {
          cwd,
          sessionId,
          sandboxGrant,
          onBatchReady: () => onExecutionReady?.(invocation.invocationId),
        });
        return { ...result, details: result.details };
      };
      if (tool.name !== "notebook_run") return execute(params);

      const values = params as { path: string };
      const requested = values.path.trim().replaceAll("\\", "/");
      const target = await resolveWorkspaceFile(cwd, requested);
      const key = createHash("sha256").update(target).digest("hex");
      // One batch owns this notebook until its last revision-checked write.
      // Use a separate cross-worker lock from the notebook output-write lock.
      const unlock = await acquireFileLock(workspaceFile(cwd, `notebook-runs/${key}`), {
        timeoutMs: 0,
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "file_lock_timeout")
          throw new Error(
            "This notebook already has an active run. Wait for it to finish before retrying.",
          );
        throw error;
      });
      try {
        context.abortSignal?.throwIfAborted();
        return await execute({ ...values, path: relative(cwd, target) });
      } finally {
        await unlock();
      }
    },
  }));
}
