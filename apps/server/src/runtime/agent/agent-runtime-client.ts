import type {
  BackgroundExecutionOperation,
  BackgroundExecutionResponse,
} from "./worker/background-bash-contract.js";
import { modelConfigSnapshotSchema } from "@pi-science/contracts";
import {
  ModelConfigService,
  modelConfigBackend,
  isAllowedModelEnvRef,
} from "../../model-config/model-config-service.js";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { runtimeApprovalQueue } from "./approval-queue.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { packagedSkillsRoot } from "../../catalog/skill-sources.js";
import { configPath } from "../../storage/persistence.js";
import { AgentRuntimeExitedError, AgentRuntimeTimeoutError } from "./agent-runtime-errors.js";
import type { AgentRuntime, RuntimeResult, RuntimeSkillPolicy } from "./agent-runtime-types.js";
import {
  workerEventSchema,
  type AgentRuntimeStartOptions,
  type WorkerCommand,
  type EnvironmentOperation,
  type EnvironmentBinding,
} from "./worker/protocol.js";
import { devWorkerEntry } from "./worker/dev-build.js";
import {
  decodeCommand,
  decodeNotification,
  validResultData,
  type RuntimeCommand,
  type RuntimeNotification,
  type RuntimeCommandName,
  type CommandParams,
  type CommandResult,
} from "./worker/command-contract.js";

export type HandleBackgroundExecution = (
  cwd: string,
  sessionId: string,
  operation: BackgroundExecutionOperation,
  signal: AbortSignal,
) => Promise<BackgroundExecutionResponse>;

export type HandleEnvironmentOperation = (
  cwd: string,
  operation: EnvironmentOperation,
  signal: AbortSignal,
) => Promise<EnvironmentBinding | null>;

type Pending = {
  command: string;
  resolve: (value: RuntimeResult) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
};
type WorkerRequest =
  | { type: "initialize"; options: AgentRuntimeStartOptions }
  | ({ type: "command" } & RuntimeCommand)
  | ({ type: "notification" } & RuntimeNotification);

const DEFAULT_TIMEOUT_MS = 30_000;
// Preserve PowerShell module lookup in the minimal Windows worker environment.
const WINDOWS_DIRECTORY_KEYS = [
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "SystemDrive",
  "PSModulePath",
] as const;
const windowsDirectoryKeys = new Set(WINDOWS_DIRECTORY_KEYS.map((name) => name.toLowerCase()));
const SYSTEM_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  ...WINDOWS_DIRECTORY_KEYS,
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "PI_SCIENCE_HOME",
  "PI_SCIENCE_STATE_ROOT",
  // Trusted launch configuration; never accept workspace overrides.
  "PI_SCIENCE_EXECUTION_MODE",
  "PI_SCIENCE_SANDBOX_PROFILES",
  "PI_SCIENCE_SANDBOX_READ_POLICY",
  "PI_SCIENCE_SANDBOX_RUNTIME_PATHS",
  "PI_SCIENCE_SANDBOX_PYTHON",
  "PI_SCIENCE_SANDBOX_PYTHON_ROOT",
  "PI_SCIENCE_SANDBOX_SOCAT",
  "PI_SCIENCE_SANDBOX_RIPGREP",
  "PI_SCIENCE_SANDBOX_BWRAP",
  "PI_SCIENCE_SANDBOX_CA_FILE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;
const WORKSPACE_ENV_KEYS = new Set([
  "PATH",
  "CONDA_PREFIX",
  "PI_SCIENCE_ENVIRONMENT_ID",
  "PI_SCIENCE_ENVIRONMENT_REVISION_ID",
  "PI_SCIENCE_ENVIRONMENT_PREFIX",
  "PYTHONNOUSERSITE",
  "PIP_USER",
  "npm_config_prefix",
  "NPM_CONFIG_PREFIX",
  "npm_config_cache",
  "NPM_CONFIG_CACHE",
  "npm_config_update_notifier",
  "PNPM_HOME",
  "COREPACK_HOME",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "CEREBRAS_API_KEY",
  "ZAI_API_KEY",
  "PI_SCIENCE_BACKEND_URL",
  "PI_SCIENCE_INTERNAL_TOKEN",
]);

function workerEntry(): { path: string; execArgv: string[] } {
  const compiled = fileURLToPath(new URL("./worker/main.js", import.meta.url));
  if (existsSync(compiled)) return { path: compiled, execArgv: [] };
  // Development runs the control plane through tsx; fork a precompiled mirror
  // when available so each session start does not transpile the worker graph.
  const dev = devWorkerEntry({
    serverRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    contractsRoot: fileURLToPath(new URL("../../../../../packages/contracts/", import.meta.url)),
  });
  if (dev) return { path: dev, execArgv: [] };
  return {
    path: fileURLToPath(new URL("./worker/main.ts", import.meta.url)),
    execArgv: ["--import", import.meta.resolve("tsx")],
  };
}

export function workerEnvironment(
  overrides: Record<string, string> = {},
  credentialEnvNames: string[] = [],
): NodeJS.ProcessEnv {
  const system = Object.fromEntries(
    SYSTEM_ENV_KEYS.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  const allowed = new Set([...WORKSPACE_ENV_KEYS, ...credentialEnvNames]);
  const workspace = Object.fromEntries(
    Object.entries(overrides).filter(
      ([name]) =>
        allowed.has(name) &&
        !windowsDirectoryKeys.has(name.toLowerCase()) &&
        name.toUpperCase() !== "HOME" &&
        name.toUpperCase() !== "PI_SCIENCE_SKILLS_DIR" &&
        name !== "PI_SCIENCE_EXECUTION_MODE" &&
        !name.startsWith("PI_SCIENCE_SANDBOX_"),
    ),
  );
  return {
    ...system,
    ...workspace,
    PI_SCIENCE_SKILLS_DIR: packagedSkillsRoot(),
    PI_SCIENCE_MCP_EXECUTABLE_PATH:
      process.env.PI_SCIENCE_MCP_EXECUTABLE_PATH ?? process.env.PATH ?? "",
  };
}

/** One IPC connection and one OS child for an AgentHarness session. */
export class AgentCoreRuntimeClient extends EventEmitter implements AgentRuntime {
  private readonly pending = new Map<string, Pending>();
  private commandSequence = 0;
  private readonly timeoutMs: number;
  private closed = false;
  private executionActivity = false;
  private notificationsPending = false;
  private notificationsRecovering = false;
  private notificationsReady = false;
  private modelRevision = 0;
  private currentSessionId = "";
  private stderrTail = "";
  private readonly executionAdmissions = new Set<Promise<void>>();
  private readonly environmentRequests = new Map<string, AbortController>();
  private readonly approvalLeases = new Map<
    string,
    { controller: AbortController; release?: () => void }
  >();
  private startupMsValue: number | null = null;

  private constructor(
    readonly child: ChildProcess,
    readonly cwd: string,
    timeoutMs: number,
    private readonly handleEnvironment?: HandleEnvironmentOperation,
    private readonly handleBackgroundBash?: HandleBackgroundExecution,
  ) {
    super();
    this.timeoutMs = timeoutMs;
    child.on("message", (message: unknown) => this.handleMessage(message));
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = `${this.stderrTail}${text}`.slice(-4_000);
      this.emit("stderr", text);
    });
    child.once("error", (error) => this.handleExit(null, null, error));
    child.once("exit", (code, signal) => this.handleExit(code, signal));
  }

  static async start(
    options: AgentRuntimeStartOptions,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    handleEnvironment?: HandleEnvironmentOperation,
    handleBackgroundBash?: HandleBackgroundExecution,
  ): Promise<AgentCoreRuntimeClient> {
    // Bind all Worker callers (sessions, titles, research and subagents) at one
    // trusted boundary. Parent tasks may retain their already validated revision.
    const backend = modelConfigBackend();
    const service = new ModelConfigService();
    const snapshot = options.settings?.modelConfigSnapshot
      ? modelConfigSnapshotSchema.parse(options.settings.modelConfigSnapshot)
      : service.readSync();
    const modelEnvironment: Record<string, string> = {};
    for (const ref of Object.values(snapshot?.credential_refs ?? {})) {
      const metadata = await service.credentials.metadata(ref);
      const name = metadata?.backend === "environment" ? metadata.environment_variable : undefined;
      if (isAllowedModelEnvRef(name) && process.env[name] !== undefined)
        modelEnvironment[name] = process.env[name]!;
    }
    const workspaceOwner =
      (!options.executionScope || options.executionScope === "workspace") &&
      !options.executionGrantId &&
      !options.sandboxCandidateId &&
      !options.delegatedAgent &&
      !options.parentSessionId &&
      !options.budgetNodeId;
    const environmentOperations = workspaceOwner ? handleEnvironment : undefined;
    const backgroundBash =
      workspaceOwner && (process.platform === "darwin" || process.platform === "linux")
        ? handleBackgroundBash
        : undefined;
    const launch = {
      ...options,
      environmentOperations: !!environmentOperations,
      backgroundBash: !!backgroundBash,
      executionDatabasePath: options.executionDatabasePath ?? configPath("state.sqlite"),
      settings: {
        ...options.settings,
        modelConfigBackend: backend,
        modelConfigSnapshot: snapshot,
        modelConfigAllowPrivate:
          options.settings?.modelConfigAllowPrivate !== false &&
          process.env.PI_SCIENCE_ALLOW_PRIVATE_PROVIDERS !== "0",
      },
    };
    const entry = workerEntry();
    const env = workerEnvironment({ ...options.env, ...modelEnvironment }, [
      ...(options.credentialEnvNames ?? []),
      ...Object.keys(modelEnvironment),
    ]);
    const forkedAt = Date.now();
    const child = fork(entry.path, [], {
      cwd: options.cwd,
      env,
      execArgv: entry.execArgv,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const client = new AgentCoreRuntimeClient(
      child,
      options.cwd,
      timeoutMs,
      environmentOperations,
      backgroundBash,
    );
    try {
      const result = await client.request(
        { type: "initialize", options: { ...launch, env: env as Record<string, string> } },
        "initialize",
      );
      if (!result.success) throw new Error(result.error ?? "agent runtime initialization failed");
      const sessionId =
        result.data && typeof result.data === "object"
          ? (result.data as { sessionId?: unknown }).sessionId
          : undefined;
      if (typeof sessionId !== "string" || !sessionId)
        throw new Error("agent runtime returned no session ID");
      client.currentSessionId = sessionId;
      client.modelRevision = snapshot.revision;
      client.startupMsValue = Date.now() - forkedAt;
      if (!options.deferActivation) {
        const activated = await client.sendCommand("activate");
        if (!activated.success)
          throw new Error(activated.error ?? "agent runtime activation failed");
      }
      return client;
    } catch (error) {
      await client.shutdown();
      throw error;
    }
  }

  get sessionId(): string {
    return this.currentSessionId;
  }
  /** Time from fork to the worker's `ready` handshake; null when it never completed. */
  get startupMs(): number | null {
    return this.startupMsValue;
  }
  get isClosed(): boolean {
    return this.closed;
  }

  async waitForExecutionAdmissions(): Promise<void> {
    await Promise.allSettled(this.executionAdmissions);
  }

  get hasActiveExecutions(): boolean {
    return this.executionActivity;
  }

  get hasPendingExecutionNotifications(): boolean {
    return this.notificationsPending;
  }

  get hasRecoveringExecutionNotifications(): boolean {
    return this.notificationsRecovering;
  }

  get hasReadyExecutionNotifications(): boolean {
    return this.notificationsReady;
  }

  get modelConfigRevision(): number {
    return this.modelRevision;
  }

  /** An idle probe needs an empty IPC queue and no intervening command. */
  get idleCheckToken(): number | undefined {
    return this.pending.size === 0 ? this.commandSequence : undefined;
  }

  sendCommand<K extends RuntimeCommandName>(
    type: K,
    params?: CommandParams<K>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<CommandResult<K>>;
  sendCommand(
    type: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<RuntimeResult>;
  sendCommand(
    type: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal,
  ): Promise<RuntimeResult> {
    const decoded = decodeCommand(type, params);
    return decoded.ok
      ? this.request({ type: "command", ...decoded.value }, type, timeoutMs, signal)
      : Promise.resolve(decoded.result);
  }

  async sendNotification(type: string, params: Record<string, unknown> = {}): Promise<void> {
    const decoded = decodeNotification(type, params);
    if (!decoded.ok) throw new Error(decoded.result.error);
    const result = await this.request({ type: "notification", ...decoded.value }, type);
    if (!result.success) throw new Error(result.error ?? `agent notification ${type} failed`);
  }

  getSkills(): Promise<RuntimeResult> {
    return this.sendCommand("get_skills");
  }
  setSkillPolicy(policy: RuntimeSkillPolicy): Promise<RuntimeResult> {
    return this.sendCommand("set_skill_policy", { policy });
  }
  refreshSkills(): Promise<RuntimeResult> {
    return this.sendCommand("refresh_skills");
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    const child = this.child;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    this.send({ type: "shutdown" }).catch(() => child.kill("SIGTERM"));
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }

  private request(
    command: WorkerRequest,
    label: string,
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal,
  ): Promise<RuntimeResult> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(new AgentRuntimeExitedError("agent worker is closed"));
    if (label !== "get_state") this.commandSequence += 1;
    const requestId = randomUUID();
    return new Promise<RuntimeResult>((resolve, reject) => {
      const finish = (callback: () => void) => {
        this.pending.delete(requestId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        callback();
      };
      // Abort stops the local wait. Once sent, the Worker can still accept the command.
      const abort = () => finish(() => reject(signal?.reason));
      const timer = setTimeout(
        () => finish(() => reject(new AgentRuntimeTimeoutError(label, timeoutMs))),
        timeoutMs,
      );
      this.pending.set(requestId, {
        command: label,
        timer,
        resolve: (result) => finish(() => resolve(result)),
        reject: (error) => finish(() => reject(error)),
      });
      signal?.addEventListener("abort", abort, { once: true });
      void this.send({ ...command, requestId } as WorkerCommand).catch((error: Error) => {
        this.pending.get(requestId)?.reject(error);
      });
    });
  }

  private send(message: WorkerCommand): Promise<void> {
    if (!this.child.connected)
      return Promise.reject(new AgentRuntimeExitedError("agent worker IPC is disconnected"));
    return new Promise((resolve, reject) => {
      this.child.send(message, (error) => (error ? reject(error) : resolve()));
    });
  }

  private handleMessage(message: unknown): void {
    const decoded = workerEventSchema.safeParse(message);
    if (!decoded.success) {
      if (
        message &&
        typeof message === "object" &&
        "requestId" in message &&
        typeof message.requestId === "string"
      ) {
        const pending = this.pending.get(message.requestId);
        if (pending) {
          this.pending.delete(message.requestId);
          clearTimeout(pending.timer);
          pending.reject(new Error("invalid agent worker response"));
        }
      }
      this.emit("malformed", "invalid agent worker event");
      return;
    }
    const value = decoded.data;
    if (value.type === "execution_activity") {
      this.executionActivity = value.running;
      this.notificationsPending = value.notifications;
      this.notificationsRecovering = value.recovering;
      this.notificationsReady = value.ready;
      if (!value.running) this.emit("tasksIdle");
      return;
    }
    if (value.type === "environment_cancel") {
      this.environmentRequests.get(value.id)?.abort();
      return;
    }
    if (value.type === "environment_request") {
      if (this.closed || this.environmentRequests.has(value.id)) return;
      const controller = new AbortController();
      this.environmentRequests.set(value.id, controller);
      const work = (async () => {
        try {
          const operation = value.operation;
          if (!this.currentSessionId) throw new Error("Session is unavailable");
          if (operation.action === "binding" || operation.action === "install") {
            if (!this.handleEnvironment)
              throw new Error("Workspace environment operations are unavailable");
            const binding = await this.handleEnvironment(this.cwd, operation, controller.signal);
            await this.send({ type: "environment_result", id: value.id, result: { binding } });
          } else {
            if (!this.handleBackgroundBash) throw new Error("Background Bash is unavailable");
            const job = await this.handleBackgroundBash(
              this.cwd,
              this.currentSessionId,
              operation,
              controller.signal,
            );
            await this.send({ type: "environment_result", id: value.id, result: { job } });
          }
        } catch (error) {
          if (!this.closed && !controller.signal.aborted) {
            await this.send({
              type: "environment_result",
              id: value.id,
              result: { error: String(error) },
            }).catch(() => undefined);
          }
        } finally {
          this.environmentRequests.delete(value.id);
        }
      })();
      if (["bash_submit", "notebook_submit", "execution_detach"].includes(value.operation.action)) {
        this.executionAdmissions.add(work);
        void work.then(() => this.executionAdmissions.delete(work));
      }
      return;
    }
    if (value.type === "approval_acquire") {
      if (this.approvalLeases.has(value.id) || this.closed) return;
      const lease: { controller: AbortController; release?: () => void } = {
        controller: new AbortController(),
      };
      this.approvalLeases.set(value.id, lease);
      void runtimeApprovalQueue
        .acquire(value.key, lease.controller.signal)
        .then(async (release) => {
          if (lease.controller.signal.aborted) {
            release();
            return;
          }
          lease.release = release;
          try {
            await this.send({ type: "approval_granted", id: value.id });
          } catch {
            this.releaseApproval(value.id);
          }
        })
        .catch(() => this.releaseApproval(value.id));
      return;
    }
    if (value.type === "approval_release") {
      this.releaseApproval(value.id);
      return;
    }
    if (value.type === "runtime_event") this.emit("event", value.event);
    if (value.type === "fatal") this.emit("stderr", value.error);
    if (value.type === "ready") this.currentSessionId = value.sessionId;
    if (value.type !== "result") return;
    const pending = this.pending.get(value.requestId);
    if (!pending) return;
    this.pending.delete(value.requestId);
    clearTimeout(pending.timer);
    if (!validResultData(pending.command, value.result)) {
      this.emit("malformed", `invalid result for ${pending.command}`);
      pending.reject(new Error(`invalid agent worker result for ${pending.command}`));
    } else pending.resolve(value.result);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null, cause?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.environmentRequests.values()) controller.abort();
    this.environmentRequests.clear();
    for (const id of this.approvalLeases.keys()) this.releaseApproval(id);
    const error = new AgentRuntimeExitedError(
      cause?.message ??
        `agent worker exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
    );
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.emit("exit", { code, signal });
  }

  private releaseApproval(id: string): void {
    const lease = this.approvalLeases.get(id);
    if (!lease) return;
    this.approvalLeases.delete(id);
    lease.controller.abort();
    lease.release?.();
  }
}
