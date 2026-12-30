import { Type } from "typebox";
import {
  executionArtifactNamePattern,
  publishExecutionOutput,
} from "../../artifacts/workspace-artifact-publisher.js";
import {
  findWindowsBash,
  windowsWorkspaceWriter,
} from "../../artifacts/windows-workspace-writer.js";
import { delimiter, join } from "node:path";
import { createHash } from "node:crypto";
import { withTaskDescription } from "./task-description.js";
import {
  createBashTool,
  NodeExecutionEnv,
  type AgentHarnessTool,
} from "@earendil-works/pi-agent-core/node";
import { withFileWriteLock, workspaceFile } from "../../../storage/persistence.js";
import {
  executionIdFor,
  executionRepository,
  type ExecutionRepository,
} from "../../executions/execution-repository.js";
import { workspacePolicy } from "../../sandbox/policy.js";
import { skillResourcePolicy } from "../../sandbox/skill-resources.js";
import { prepareSandbox, type PreparedSandbox } from "../../sandbox/process.js";
import { bashDependencies, SANDBOX_RUNTIME } from "../../sandbox/settings.js";
import { executionGrantPolicy } from "../../sandbox/execution-grants.js";
import { type SandboxIdentity } from "./confined-read-tool.js";
import { toolEnvironment } from "../agent-runtime-environment.js";
import { snapshotSandboxOutputs } from "../../sandbox/artifacts.js";
import {
  beginWorkspaceExecution,
  workspaceWriterGuard,
} from "../../artifacts/workspace-execution-capture.js";
import { diffWorkspaceSnapshots } from "../../artifacts/workspace-artifact-snapshot.js";
import { previewWorkspaceChanges } from "../../executions/workspace-change-preview.js";
import { ToolProgressCollector } from "./progress/collector.js";
import { DEFAULT_PROGRESS_ADAPTERS } from "./progress/registry.js";
import { readToolProgressStream } from "./tool-progress-stream.js";

import type { RequestEnvironment } from "./environment-bridge.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import { parsePythonInstallCommand } from "./python-install-command.js";
import { approveLocalExecution } from "./local-execution-approval.js";

type EnvironmentOperations = {
  request: RequestEnvironment;
  confirm: InteractionBridge["confirmPermission"];
};
import type { RequestBackgroundExecution } from "./background-bash-contract.js";
import {
  awaitBackgroundExecution,
  backgroundExecutionResult,
  waitSecondsParameter,
} from "./background-bash-tool.js";

type Tool = AgentHarnessTool<{ env: NodeExecutionEnv }>;
/** Require a display description and run upstream Bash with the selected OS backend. */
export function sandboxBashTool(
  identity: SandboxIdentity,
  hostEnvironment: Record<string, string> = toolEnvironment(process.env),
  skillDirectories: () => Promise<string[]> = async () => [],
  getExecutions: () => Promise<ExecutionRepository> = async () => executionRepository,
  environments?: EnvironmentOperations,
  interactions?: InteractionBridge,
  background?: RequestBackgroundExecution,
  onExecutionReady?: (invocationId: string) => void,
): Tool {
  const original = createBashTool();
  const parameters = withTaskDescription(original.parameters);
  Object.assign((parameters as { properties: object }).properties, {
    output_artifact: Type.Optional(
      Type.String({
        pattern: executionArtifactNamePattern,
        description:
          "Archive this synchronous command's combined UTF-8 output under this filename. Use stdout for result data. The live workspace is not read for this artifact.",
      }),
    ),
  });
  if (background)
    Object.assign((parameters as { properties: object }).properties, {
      wait_seconds: waitSecondsParameter,
    });
  return {
    ...original,
    parameters,
    description: `Use for running programs, scripts, tests, builds, scientific computations and operations that require a shell. For one-level directory listings, use the ls command. When available, prefer glob for finding files by name, grep for searching file contents, and read for inspecting a known file. A dedicated tool's access_denied result is not a reason to retry the same access through Bash.\n${original.description}${background ? "\nSet wait_seconds to start a managed Bash task and return after that wait. Use execution_control to inspect or cancel it." : ""}${environments ? "\nFor Python dependencies, use a separate python -m pip install <package> call to request confirmation for a workspace environment change. Quote package specs containing extras or comparison operators." : ""}\nSandbox paths: use "$TMPDIR" or Python tempfile for temporary files within this call; they are removed afterwards. For cross-call intermediates use a normal workspace directory such as data/work/. Do not hard-code /tmp or hidden .tmp/. Skill resource directories, when granted, are read-only; place helper outputs in the workspace or "$TMPDIR". HTTP downloads must check failure status and use timeouts. Progress is read automatically from tqdm bars, \`pv --format '%b/%s '\`, \`rsync --info=progress2\` and \`dd status=progress\`. Any other program can report its own count by writing a complete line starting with <<pi-progress>> followed by a space and a JSON object such as {"version":1,"scopeId":"process-files:1","scopeLabel":"Processing files","current":72,"total":100,"unit":"files","totalKind":"fixed"}.`,
    async execute(id, params, update, ctx, invocation, context) {
      const confined =
        !!identity.executionGrantId ||
        !!identity.candidateId ||
        identity.executionScope === "candidate" ||
        identity.executionScope === "confined";
      if (confined && !identity.executionGrantId)
        throw new Error(
          "Candidate execution requires a server-bound candidate or generic execution grant",
        );
      const values = params as {
        command: string;
        description?: string;
        timeout?: number;
        wait_seconds?: number;
        output_artifact?: string;
      };
      const timeout = values.timeout ?? 600;
      if (!Number.isFinite(timeout) || timeout <= 0)
        throw new Error("Invalid timeout: must be a finite number of seconds");
      const operations = !confined && !identity.delegatedAgent ? environments : undefined;
      const packages = operations ? parsePythonInstallCommand(values.command) : null;
      const outputArtifact = values.output_artifact;
      const wait = values.wait_seconds;
      if (outputArtifact !== undefined) {
        if (
          typeof outputArtifact !== "string" ||
          !new RegExp(executionArtifactNamePattern).test(outputArtifact)
        )
          throw new Error("Invalid artifact filename");
        if (wait !== undefined || packages)
          throw new Error("Output artifacts require a synchronous Bash command");
      }
      if (wait !== undefined) {
        if (!background || confined || identity.delegatedAgent || !interactions)
          throw new Error("Background Bash is unavailable in this session");
        if (!Number.isFinite(wait) || wait < 0 || wait > 600)
          throw new Error("Invalid wait_seconds");
        if (parsePythonInstallCommand(values.command))
          throw new Error("Use synchronous Bash for managed package installation");
      }
      if (!confined && !identity.delegatedAgent && !packages && interactions) {
        update({ content: [], details: { approval: "waiting" } });
        try {
          if (
            !(await approveLocalExecution(
              interactions,
              identity.cwd,
              identity.sessionId,
              "bash",
              values.command,
              id,
              context.abortSignal,
            ))
          )
            throw new Error("Bash execution was declined");
        } finally {
          update({ content: [], details: { approval: "resolved" } });
        }
      }
      const current = await operations?.request({ action: "binding" }, context.abortSignal);
      const environment = { ...hostEnvironment };
      if (current) {
        const previousPrefix = environment.PI_SCIENCE_ENVIRONMENT_PREFIX;
        const previousBin = previousPrefix ? join(previousPrefix, "bin") : undefined;
        environment.PATH = [
          join(current.prefix, "bin"),
          ...(environment.PATH ?? "")
            .split(delimiter)
            .filter((entry) => entry && entry !== previousBin),
        ].join(delimiter);
        environment.CONDA_PREFIX = current.prefix;
        environment.PI_SCIENCE_ENVIRONMENT_PREFIX = current.prefix;
        environment.PI_SCIENCE_ENVIRONMENT_REVISION_ID = current.revisionId;
        environment.PI_SCIENCE_ENVIRONMENT_ID = current.environmentId;
      }
      const revision = environment.PI_SCIENCE_ENVIRONMENT_REVISION_ID;
      const resources = confined ? [] : await skillDirectories();
      const policy = confined
        ? await executionGrantPolicy(identity, revision, "bash")
        : await skillResourcePolicy(
            await workspacePolicy(
              identity.cwd,
              revision,
              "analysis",
              identity.delegatedAgent ? undefined : identity.sessionId,
              context.abortSignal,
            ),
            resources,
          );
      if (wait !== undefined && background) {
        const job = await background(
          {
            action: "bash_submit",
            command: values.command,
            description: values.description ?? "Bash execution",
            timeout: Math.min(timeout, 600),
            waitSeconds: wait,
            operationId: invocation.operationId,
            invocationId: invocation.invocationId,
            toolCallId: id,
            turnId: invocation.turnId,
            policyId: policy.id,
            skillDirectories: resources,
          },
          context.abortSignal,
        );
        if (Array.isArray(job) || !("execution_id" in job))
          throw new Error("Invalid background Bash submission response");
        return backgroundExecutionResult(
          await awaitBackgroundExecution(background, job, wait, context.abortSignal, true),
          true,
        );
      }
      const binding = confined ? { directory: policy.cwd } : undefined;
      const evidencePolicy = packages
        ? { admission_policy_id: policy.id }
        : { sandbox_policy_id: policy.id };
      const run = async () => {
        context.abortSignal?.throwIfAborted();
        if (binding) await executionGrantPolicy(identity, revision, "bash");
        const executionId = executionIdFor(
          "bash",
          identity.sessionId,
          invocation.operationId,
          invocation.invocationId,
        );
        let prepared: PreparedSandbox | undefined;
        let env: NodeExecutionEnv | undefined;
        let started = false;
        let installationTimeout: AbortSignal | undefined;
        let outcome: { exitCode?: number | null; errorCode?: string } = {};
        let before: Awaited<ReturnType<typeof snapshotSandboxOutputs>> | undefined;
        let activity: Awaited<ReturnType<typeof beginWorkspaceExecution>> | undefined;
        let captured: ReturnType<typeof captureOutputs> | undefined;
        let evidenceSince: string | undefined;
        let overlappingExecution = false;
        let evidenceError: string | undefined;
        const noteEvidenceError = (error: unknown) => {
          evidenceError = error instanceof Error ? error.message : String(error);
        };
        const evidenceWarning = () =>
          evidenceError ? { artifact_capture_error: evidenceError } : {};
        async function captureOutputs() {
          await env?.cleanup(context);
          const after = before ? await snapshotSandboxOutputs(identity.cwd, policy) : null;
          const diff =
            before && after ? diffWorkspaceSnapshots(before, after) : { created: [], modified: [] };
          const paths = [...diff.created, ...diff.modified].map(({ path }) => path);
          // The activity fence covers current writers. Retain the execution check
          // for writers admitted by workers using the older evidence protocol.
          const overlap =
            overlappingExecution ||
            (evidenceSince !== undefined &&
              (await executions.hasOverlappingFileExecution(
                identity.cwd,
                executionId,
                evidenceSince,
              )));
          const attribution = overlap
            ? {
                attributionSkipped: "concurrent_execution" as const,
                artifacts: [],
                files: { written: [] },
                failures: [],
              }
            : await activity?.capture(policy, paths, {
                tool: "bash",
                executionId,
                sessionId: identity.sessionId,
              });
          const published = new Set(attribution?.files.written.map(({ path }) => path));
          return {
            attributionSkipped: attribution?.attributionSkipped,
            observedPaths: paths.filter((path) => !published.has(path)),
            artifacts: attribution?.artifacts ?? [],
            files: attribution?.files,
            failures: attribution?.failures ?? [],
          };
        }
        const outputs = () =>
          (captured ??= captureOutputs().catch((error: unknown) => {
            noteEvidenceError(error);
            return {
              attributionSkipped: undefined,
              observedPaths: [],
              files: undefined,
              artifacts: [],
              failures: [{ path: "", error: String(error) }],
            };
          }));
        const executions = await getExecutions();
        try {
          if (await executions.get(identity.cwd, executionId))
            throw new Error(
              "Bash invocation already recorded; inspect its result before issuing a new invocation",
            );
          await executions.start(identity.cwd, {
            execution_id: executionId,
            kind: "tool",
            surface: "local",
            producer: "bash",
            correlation: {
              session_id: identity.sessionId,
              operation_id: invocation.operationId,
              tool_call_id: invocation.invocationId,
              ...(identity.candidateId ? { candidate_id: identity.candidateId } : {}),
            },
            request: {
              ...(packages ? { operation: "environment_install", source: "pypi", packages } : {}),
              ...(policy.executionGrant ? { execution_grant_id: policy.executionGrant.id } : {}),
              ...(outputArtifact ? { output_artifact: outputArtifact } : {}),
              command: ["/bin/bash", "-c", values.command],
              timeout_seconds: Math.min(timeout, 600),
            },
            runtime: {
              sandbox: packages || policy.mode === "required" ? SANDBOX_RUNTIME : "trusted-host",
              ...evidencePolicy,
              execution_mode: packages ? "required" : policy.mode,
              ...(revision ? { environment_revision_id: revision } : {}),
            },
          });
          started = true;
          if (packages && operations) {
            if (!current)
              throw new Error("Bind a managed Python environment before installing packages");
            update({ content: [], details: { approval: "waiting" } });
            const approved = await operations.confirm(
              "Install Python packages",
              `Workspace: ${identity.cwd}\nSource: PyPI\nPackages: ${packages.join(", ")}\nCurrent revision: ${current.revisionId}\nThe next Notebook call will restart any open kernel if the revision changes.`,
              context.abortSignal,
              id,
            );
            update({ content: [], details: { approval: "resolved" } });
            context.abortSignal?.throwIfAborted();
            if (!approved) throw new Error("Python package installation was declined");
            onExecutionReady?.(invocation.invocationId);
            installationTimeout = AbortSignal.timeout(Math.ceil(Math.min(timeout, 600) * 1000));
            const signal = context.abortSignal
              ? AbortSignal.any([installationTimeout, context.abortSignal])
              : installationTimeout;
            const installed = await operations.request(
              { action: "install", packages, expectedRevisionId: current.revisionId },
              signal,
            );
            if (!installed)
              throw new Error("Installation did not return a workspace environment binding");
            const details = {
              execution_id: executionId,
              packages,
              previous_revision_id: current.revisionId,
              environment_revision_id: installed.revisionId,
            };
            await executions.finish(identity.cwd, executionId, {
              status: "succeeded",
              producer: "bash",
              result: { ...details, ...evidencePolicy },
            });
            const message =
              installed.revisionId === current.revisionId
                ? "The requested Python packages are already installed."
                : "Python packages installed. Subsequent Bash and Notebook calls use the new revision. Open Notebook kernels restart on their next call and clear in-memory state.";
            return {
              content: [{ type: "text" as const, text: `${message}\n${JSON.stringify(details)}` }],
              details,
            };
          }
          const dependencies = [
            ...new Set([
              ...(environment.PI_SCIENCE_ENVIRONMENT_PREFIX
                ? [environment.PI_SCIENCE_ENVIRONMENT_PREFIX]
                : []),
              ...bashDependencies(),
            ]),
          ];
          const windows = process.platform === "win32";
          const windowsBash = windows ? await findWindowsBash() : undefined;
          activity = await beginWorkspaceExecution(identity.cwd, undefined, windows);
          const guard = windows ? undefined : workspaceWriterGuard(activity.handle);
          const writerId = activity.handle.id;
          prepared =
            policy.mode === "required"
              ? await prepareSandbox(
                  policy,
                  ["/bin/bash", "--noprofile", "--norc"],
                  dependencies,
                  Math.min(timeout, 600),
                  undefined,
                  undefined,
                  current
                    ? {
                        CONDA_PREFIX: current.prefix,
                        PI_SCIENCE_ENVIRONMENT_PREFIX: current.prefix,
                        PI_SCIENCE_ENVIRONMENT_REVISION_ID: current.revisionId,
                        PI_SCIENCE_ENVIRONMENT_ID: current.environmentId,
                      }
                    : {},
                  { cwd: identity.cwd, sessionId: identity.sessionId },
                  context.abortSignal,
                  guard,
                )
              : undefined;
          env = new NodeExecutionEnv({
            cwd: policy.cwd,
            ...(prepared || windows
              ? { shellPath: prepared?.shell ?? windowsWorkspaceWriter }
              : {}),
          });
          // Upstream throws on nonzero exits and omits the code from the thrown
          // error. Observe its structured OS result without parsing output text.
          const exec = env.exec.bind(env);
          env.exec = async (command, ...args) => {
            const result = await exec(
              guard && !prepared ? `${guard}\n${command}` : command,
              ...args,
            );
            outcome = result.ok
              ? { exitCode: result.value.exitCode }
              : { errorCode: result.error.code };
            return result;
          };
          context.abortSignal?.throwIfAborted();
          try {
            evidenceSince = new Date().toISOString();
            overlappingExecution = await executions.hasOverlappingFileExecution(
              identity.cwd,
              executionId,
              evidenceSince,
            );
            before = await snapshotSandboxOutputs(identity.cwd, policy);
          } catch (error) {
            noteEvidenceError(error);
          }
          const safeOriginal = createBashTool({
            prepare(execution) {
              execution.env = prepared?.env ?? toolEnvironment(environment);
              if (windowsBash)
                Object.assign(execution.env, {
                  PI_SCIENCE_WRITER_SHELL: windowsBash,
                  PI_SCIENCE_WRITER_OWNER: String(process.pid),
                  PI_SCIENCE_WRITER_ID: writerId,
                });
              execution.inheritEnv = false;
            },
          });
          const collector = new ToolProgressCollector({
            command: values.command,
            adapters: DEFAULT_PROGRESS_ADAPTERS,
          });
          let latestUpdate:
            | [Parameters<typeof update>[0], Parameters<typeof update>[1]]
            | undefined;
          onExecutionReady?.(invocation.invocationId);
          const rawResult = await safeOriginal.execute(
            id,
            { ...values, timeout: Math.min(timeout, 600) },
            (snapshot, options) => {
              const readings = snapshot.content.map((part) =>
                part.type === "text" ? collector.observe(part.text) : undefined,
              );
              const progress = readings
                .map((reading) => reading?.progress)
                .filter((value) => value !== undefined)
                .at(-1);
              latestUpdate = [snapshot, options];
              if (!progress && !snapshot.content.some((part) => part.type === "text" && part.text))
                return update(snapshot, options);
              return update(
                {
                  ...snapshot,
                  content: snapshot.content.map((part, index) =>
                    part.type === "text" ? { ...part, text: readings[index]!.text } : part,
                  ),
                  details: { ...snapshot.details, ...(progress ? { progress } : {}) },
                },
                options,
              );
            },
            { ...ctx, env },
            invocation,
            context,
          );
          // The refresh limit can hold the newest value back. The call is not
          // allowed to end showing a count the tool has already passed.
          const finalProgress = collector.finish().progress;
          // finish() only hands out a value it has not published yet, so a
          // value the live row already shows is absent there. The collector's
          // current value is the settled truth in both cases.
          const settledProgress = finalProgress ?? collector.current;
          if (finalProgress && latestUpdate) {
            const [snapshot, options] = latestUpdate;
            const details =
              snapshot.details && typeof snapshot.details === "object"
                ? (snapshot.details as Record<string, unknown>)
                : {};
            update({ ...snapshot, details: { ...details, progress: finalProgress } }, options);
          }
          const result = {
            ...rawResult,
            content: rawResult.content.map((part) =>
              part.type === "text"
                ? { ...part, text: readToolProgressStream(part.text).text }
                : part,
            ),
          };
          const {
            attributionSkipped,
            observedPaths,
            files,
            artifacts: capturedArtifacts,
            failures,
          } = await outputs();
          const artifacts = [...capturedArtifacts];
          if (outputArtifact) {
            try {
              if (rawResult.details?.truncation) throw new Error("Command output was truncated");
              const capturedText =
                latestUpdate?.[0].content.find((part) => part.type === "text")?.text ?? "";
              artifacts.push(
                await publishExecutionOutput(identity.cwd, outputArtifact, capturedText, {
                  tool: "bash",
                  executionId,
                  sessionId: identity.sessionId,
                  source: "command_output",
                }),
              );
            } catch (error) {
              failures.push({ path: outputArtifact, error: String(error) });
            }
          }
          await executions.finish(identity.cwd, executionId, {
            status: "succeeded",
            producer: "bash",
            result: {
              sandbox_policy_id: policy.id,
              exit_code: outcome.exitCode,
              output_preview: result.content
                .filter((part) => part.type === "text")
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("\n")
                .slice(0, 16 * 1024),
              workspace_changes_observed: observedPaths,
              ...evidenceWarning(),
              ...(attributionSkipped ? { artifact_attribution_skipped: attributionSkipped } : {}),
              ...(failures.length ? { artifact_publish_errors: failures } : {}),
            },
            files,
            artifacts,
          });
          const references = {
            execution_id: executionId,
            artifact_refs: artifacts,
            ...(outputArtifact && failures.length ? { artifact_publish_errors: failures } : {}),
            ...previewWorkspaceChanges(observedPaths),
          };
          const details = {
            ...result.details,
            execution_id: executionId,
            // The settled row keeps its measured progress, and history restores
            // it from the persisted tool result details.
            ...(settledProgress ? { progress: settledProgress } : {}),
            ...(typeof outcome.exitCode === "number"
              ? { exit_code: outcome.exitCode, exitCode: outcome.exitCode }
              : {}),
          };
          return binding || outputArtifact || artifacts.length || observedPaths.length
            ? {
                ...result,
                content: [
                  ...result.content,
                  { type: "text" as const, text: JSON.stringify(references) },
                ],
                details: { ...details, ...references },
              }
            : { ...result, details };
        } catch (error) {
          const message = readToolProgressStream(
            error instanceof Error ? error.message : String(error),
          ).text;
          const timedOut =
            installationTimeout?.aborted ||
            outcome.errorCode === "timeout" ||
            (context.abortSignal?.reason instanceof Error &&
              context.abortSignal.reason.message === "Execution time budget exhausted");
          if (started) {
            const { attributionSkipped, observedPaths, files, artifacts, failures } =
              await outputs();
            await executions.finish(identity.cwd, executionId, {
              status: timedOut
                ? "timed_out"
                : outcome.errorCode === "aborted" || context.abortSignal?.aborted
                  ? "cancelled"
                  : "failed",
              producer: "bash",
              result: {
                error: message,
                ...evidencePolicy,
                ...(outcome.exitCode !== undefined ? { exit_code: outcome.exitCode } : {}),
                ...(outcome.errorCode ? { execution_error_code: outcome.errorCode } : {}),
                workspace_changes_observed: observedPaths,
                ...evidenceWarning(),
                ...(attributionSkipped ? { artifact_attribution_skipped: attributionSkipped } : {}),
                ...(failures.length ? { artifact_publish_errors: failures } : {}),
              },
              files,
              artifacts,
            });
            const failure = new Error(
              `${message}\n${JSON.stringify({ execution_id: executionId, artifact_refs: artifacts, ...previewWorkspaceChanges(observedPaths) })}`,
              { cause: error },
            );
            if (timedOut) failure.name = "ExecutionTimeoutError";
            throw failure;
          }
          throw error;
        } finally {
          try {
            await env?.cleanup(context);
            await prepared?.cleanup();
          } finally {
            await activity?.close();
          }
        }
      };
      // Retain the legacy lock filename so old/new producers cannot race on one root.
      return binding
        ? withFileWriteLock(
            workspaceFile(
              identity.cwd,
              `sandbox-candidates/${createHash("sha256").update(binding.directory).digest("hex")}.json`,
            ),
            run,
          )
        : run();
    },
  };
}
