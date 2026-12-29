import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import type { TSchema } from "typebox";
import { withTaskDescription } from "./task-description.js";
import registerNotebookTools, {
  runWorkspaceNotebookCells,
} from "../../shared/extensions/pi-science-notebook.js";
import { realpath, lstat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { isWithin } from "../../sandbox/policy.js";
import { confinedKernelGrant, workerKernelGrant } from "../../sandbox/kernel-authorization.js";
import { executionGrantPolicy } from "../../sandbox/execution-grants.js";
import { type SandboxIdentity } from "./confined-read-tool.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import {
  notebookRunParamsSchema,
  type RequestBackgroundExecution,
} from "./background-bash-contract.js";
import {
  awaitBackgroundExecution,
  backgroundExecutionResult,
  waitSecondsParameter,
} from "./background-bash-tool.js";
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
    context: { cwd: string; sessionId: string; operationId?: string; sandboxGrant?: string },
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
  background?: RequestBackgroundExecution,
  onExecutionReady?: (invocationId: string) => void,
): AgentHarnessTool<{ env: NodeExecutionEnv }>[] {
  const registered: LegacyNotebookTool[] = [];
  registerNotebookTools({ registerTool: (tool: LegacyNotebookTool) => registered.push(tool) });
  return registered.map((tool) => {
    const canBackground =
      tool.name === "notebook_run" && background && process.env.PI_SCIENCE_INTERNAL_TOKEN;
    const parameters =
      tool.name === "notebook_run" ? withTaskDescription(tool.parameters) : tool.parameters;
    if (canBackground)
      Object.assign((parameters as { properties: object }).properties, {
        wait_seconds: waitSecondsParameter,
      });
    return {
      name: tool.name,
      label: tool.label,
      description: [
        tool.description,
        tool.promptSnippet,
        ...(tool.promptGuidelines ?? []),
        canBackground
          ? "Use wait_seconds: 0 to run in the background, or set a positive wait before returning the execution ID. Use execution_control to collect or cancel."
          : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
      parameters,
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
        if (
          tool.name === "notebook_run" &&
          params &&
          typeof params === "object" &&
          "wait_seconds" in params
        ) {
          if (!canBackground || !background || !sandboxGrant || !interactions)
            throw new Error("Background Notebook execution is unavailable in this session");
          const { wait_seconds, description, ...input } = params as {
            wait_seconds: number;
            description?: string;
          };
          if (!Number.isFinite(wait_seconds) || wait_seconds < 0 || wait_seconds > 600)
            throw new Error("Invalid wait_seconds");
          const job = await background(
            {
              action: "notebook_submit",
              waitSeconds: wait_seconds,
              params: notebookRunParamsSchema.parse(input),
              grant: sandboxGrant,
              description: description ?? "Notebook execution",
              operationId: invocation.operationId,
              invocationId: invocation.invocationId,
              toolCallId: toolCallId,
              turnId: invocation.turnId,
            },
            context.abortSignal,
          );
          if (Array.isArray(job) || !("execution_id" in job))
            throw new Error("Invalid Notebook submission response");
          return backgroundExecutionResult(
            await awaitBackgroundExecution(
              background,
              job,
              wait_seconds,
              context.abortSignal,
              true,
            ),
            true,
          );
        }
        const execute = tool.name === "notebook_run" ? runWorkspaceNotebookCells : tool.execute;
        const result = await execute(toolCallId, params, context.abortSignal, onUpdate, {
          cwd,
          sessionId,
          operationId: invocation.operationId,
          sandboxGrant,
          sharedSessionKernel: !background && !!onExecutionReady,
          onBatchReady: () => onExecutionReady?.(invocation.invocationId),
        });
        return { ...result, details: result.details };
      },
    };
  });
}
