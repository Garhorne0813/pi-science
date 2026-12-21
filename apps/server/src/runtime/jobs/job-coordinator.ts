import { ApplicationError, type ApplicationErrorKind } from "../../modules/application-error.js";
import { workspaceIdentity } from "../agent/workspace-session-identity.js";
import { ExecutionBudgetLedger, watchExecutionDeadline } from "../executions/execution-budget.js";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  configPath,
  metadataRoot,
  readJson,
  withFileWriteLock,
  writeJsonAtomic,
} from "../../storage/persistence.js";
import type { JobRepository } from "../../storage/sqlite/repositories/job-repository.js";
import { WorkspaceEnvironmentService } from "../workspace/workspace-environment.js";
import {
  executionIdFor,
  executionRepository,
  type ExecutionRepository,
  type StartExecutionInput,
} from "../executions/execution-repository.js";
import {
  detectJobCapabilities,
  type JobCapabilityOptions,
  type JobCapabilityReport,
} from "./job-capabilities.js";
import { restrictLocalJobEnvironment, restrictResearchEnvironment } from "./job-environment.js";
import { JobLeaseManager } from "./job-lease-manager.js";
import { ProcessSupervisor, type SpawnedJobProcess } from "./job-process-supervisor.js";
import {
  isNonterminal,
  isTerminal,
  transitionJobStatus,
  type JobChildIdentity,
  type JobOwnerProcessIdentity,
  type JobOwnership,
  type JobProcessIdentity,
  type JobRecord,
  type JobRequirement,
} from "./job-types.js";
import {
  canonicalDirectory,
  identifyPolicy,
  isWithin,
  operatorExecutionMode,
  workspacePolicy,
} from "../sandbox/policy.js";
import { prepareSandbox, launcherPath, type PreparedSandbox } from "../sandbox/process.js";
import { skillResourcePolicy } from "../sandbox/skill-resources.js";
import { snapshotSandboxOutputs } from "../sandbox/artifacts.js";
import {
  beginWorkspaceExecution,
  workspaceWriterGuard,
} from "../artifacts/workspace-execution-capture.js";
import { diffWorkspaceSnapshots } from "../artifacts/workspace-artifact-snapshot.js";
import { bashDependencies, SANDBOX_RUNTIME } from "../sandbox/settings.js";

export type {
  JobChildIdentity,
  JobOwnerProcessIdentity,
  JobOwnership,
  JobProcessIdentity,
  JobRecord,
  JobRequirement,
  JobStatus,
  PublicJobRecord,
} from "./job-types.js";
export { publicJobRecord, isNonterminal, isTerminal, transitionJobStatus } from "./job-types.js";
export { restrictLocalJobEnvironment, restrictResearchEnvironment } from "./job-environment.js";
export { windowsTaskkillArgs } from "./job-process-supervisor.js";

export interface ConversationBashJob {
  waitSeconds?: number;
  sessionId: string;
  operationId: string;
  policyId: string;
  skillDirectories: string[];
  deadline: number;
  signal: AbortSignal;
  isForegroundWaiting(executionId: string): Promise<boolean>;
  onComplete(record: JobRecord, observedPaths: string[]): Promise<void>;
}

export interface JobCoordinatorHooks {
  beforeSpawn?: (record: Readonly<JobRecord>) => Promise<void>;
  testBeforeAuthorizedSpawn?: (record: Readonly<JobRecord>) => Promise<void>;
  beforeTerminalSave?: (record: Readonly<JobRecord>) => Promise<void>;
  platform?: NodeJS.Platform;
  now?: () => number;
  leaseMs?: number;
  heartbeatMs?: number;
  ownerProcessAlive?: (pid: number, ownership: Readonly<JobOwnership>) => boolean;
  ownerProcessIdentity?: (pid: number, platform: NodeJS.Platform) => JobOwnerProcessIdentity | null;
  childStartIdentity?: (pid: number, platform: NodeJS.Platform) => JobProcessIdentity | null;
  reapChild?: (
    identity: Readonly<JobChildIdentity>,
  ) => "reaped" | "identity-mismatch" | "unverifiable" | "missing";
  onHeartbeatStarted?: (jobId: string) => void;
  onHeartbeatStopped?: (jobId: string) => void;
}

export class JobRequestError extends ApplicationError {
  constructor(
    message: string,
    kind: ApplicationErrorKind = "invalid_input",
    code = "invalid_request",
  ) {
    super(kind, code, message);
  }
}

export class JobCoordinator {
  private closing = false;
  private reconciliationTimer?: NodeJS.Timeout;
  private reconciling?: Promise<void>;
  private readonly knownWorkspaces = new Set<string>();

  async startReconciliation(workspaces: () => Promise<string[]>): Promise<void> {
    if (this.reconciliationTimer || this.closing) return;
    const reconcile = () => {
      if (this.reconciling || this.closing) return this.reconciling ?? Promise.resolve();
      this.reconciling = (async () => {
        for (const cwd of new Set([
          ...this.knownWorkspaces,
          ...(await workspaces()),
          ...(await this.persistedWorkspaces()),
        ])) {
          try {
            const records = await this.list(cwd, Number.MAX_SAFE_INTEGER);
            if (!this.repository && records.length) await this.rememberWorkspace(cwd);
          } catch (error) {
            this.log("Job reconciliation failed", { cwd, error: String(error) });
          }
        }
      })()
        .catch((error: unknown) => this.log("Job reconciliation failed", { error: String(error) }))
        .finally(() => {
          this.reconciling = undefined;
        });
      return this.reconciling;
    };
    this.reconciliationTimer = setInterval(() => {
      void reconcile();
    }, 30_000);
    this.reconciliationTimer.unref();
    await reconcile();
  }
  private readonly processes: ProcessSupervisor;
  private readonly leases: JobLeaseManager;
  private readonly conversationJobs = new Map<string, { cwd: string; sessionId: string }>();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly cancelled = new Set<string>();
  private log: (message: string, details: Record<string, unknown>) => void = (message, details) =>
    console.error(message, details);
  configureLogging(log: (message: string, details: Record<string, unknown>) => void): void {
    this.log = log;
  }
  private readonly now: () => number;

  constructor(
    private readonly environments: Pick<WorkspaceEnvironmentService, "environment"> &
      Partial<Pick<WorkspaceEnvironmentService, "status">> = new WorkspaceEnvironmentService(),
    private readonly hooks: JobCoordinatorHooks = {},
    private readonly executions: Pick<
      ExecutionRepository,
      "start" | "finish"
    > = executionRepository,
    private readonly repository?: JobRepository,
  ) {
    this.now = hooks.now ?? Date.now;
    this.processes = new ProcessSupervisor({
      platform: hooks.platform,
      childStartIdentity: hooks.childStartIdentity,
    });
    this.leases = new JobLeaseManager({
      ...hooks,
      stopChild: (jobId) => this.processes.terminate(jobId),
    });
  }

  capabilities(
    requirement: JobRequirement,
    options: JobCapabilityOptions = {},
  ): JobCapabilityReport {
    return detectJobCapabilities(requirement, options);
  }

  async capabilitiesForWorkspace(
    cwd: string,
    requirement: JobRequirement,
  ): Promise<JobCapabilityReport> {
    if (!this.environments.status) return this.capabilities(requirement, { cwd });
    const status = await this.environments.status(cwd);
    return this.capabilities(requirement, {
      cwd,
      environment_revision_id: status.revision_id ?? null,
      environment_ready: status.revision_id ? status.ready : null,
      environment_prefix: status.prefix,
      environment_packages: status.packages,
    });
  }

  async submit(
    cwd: string,
    body: Record<string, unknown>,
    budgetBinding?: { owner: string; nodeId?: string },
    conversation?: ConversationBashJob,
  ): Promise<JobRecord> {
    if (this.closing)
      throw new JobRequestError(
        "Job coordinator is shutting down",
        "unavailable",
        "service_unavailable",
      );
    this.knownWorkspaces.add(resolve(cwd));
    const key = body.idempotency_key;
    if (key !== undefined) {
      if (typeof key !== "string" || !key.length || key.length > 200)
        throw new JobRequestError("Invalid idempotency_key");
      const jobId = `job_${createHash("sha256").update(resolve(cwd)).update("\0").update(key).digest("hex").slice(0, 16)}`;
      const digest = createHash("sha256")
        .update(
          JSON.stringify(canonicalRequest({ ...body, idempotency_key: undefined, budgetBinding })),
        )
        .digest("hex");
      return withFileWriteLock(join(this.jobsDir(cwd), `${jobId}.submission`), async () => {
        const existing = await this.get(cwd, jobId);
        if (existing) {
          if (existing.environment.request_digest !== digest)
            throw new JobRequestError(
              "idempotency_key was already used with different job content",
              "conflict",
              "idempotency_conflict",
            );
          return existing;
        }
        return this.submitNew(cwd, body, budgetBinding, { jobId, digest }, conversation);
      });
    }
    return this.submitNew(cwd, body, budgetBinding, undefined, conversation);
  }

  private async submitNew(
    cwd: string,
    body: Record<string, unknown>,
    budgetBinding?: { owner: string; nodeId?: string },
    identity?: { jobId: string; digest: string },
    conversation?: ConversationBashJob,
  ): Promise<JobRecord> {
    conversation?.signal.throwIfAborted();
    const command = parseCommand(body.command);
    if (!command.length) throw new JobRequestError("command is empty");
    const requirement = (
      body.requirement && typeof body.requirement === "object" ? body.requirement : {}
    ) as JobRequirement;
    const baseEnvironment = await this.environments.environment(cwd);
    const check = this.capabilities(requirement, {
      cwd,
      environment: baseEnvironment,
      environment_revision_id: baseEnvironment.PI_SCIENCE_ENVIRONMENT_REVISION_ID ?? null,
      environment_ready: baseEnvironment.PI_SCIENCE_ENVIRONMENT_REVISION_ID ? true : null,
      environment_prefix: baseEnvironment.PI_SCIENCE_ENVIRONMENT_PREFIX ?? null,
    });
    if (check.status === "blocked")
      throw new JobRequestError(check.reasons.join("; "), "unsupported", "capability_unavailable");
    const requestedEnvironment =
      body.env && typeof body.env === "object"
        ? Object.fromEntries(
            Object.entries(body.env as Record<string, unknown>).filter(
              (entry): entry is [string, string] =>
                /^PI_SCIENCE_[A-Z0-9_]+$/.test(entry[0]) && typeof entry[1] === "string",
            ),
          )
        : {};
    const surface = typeof body.surface === "string" ? body.surface : "local";
    const platform = this.hooks.platform ?? process.platform;
    const environment = {
      ...(surface.startsWith("research")
        ? restrictResearchEnvironment(baseEnvironment, platform)
        : restrictLocalJobEnvironment(baseEnvironment, platform)),
      ...requestedEnvironment,
    };
    let executionCwd =
      typeof body.execution_cwd === "string" ? resolve(body.execution_cwd) : resolve(cwd);
    const executionRelative = relative(resolve(cwd), executionCwd);
    if (
      isAbsolute(executionRelative) ||
      executionRelative === ".." ||
      executionRelative.startsWith("../") ||
      executionRelative.startsWith("..\\")
    )
      throw new JobRequestError("execution cwd escapes the workspace");
    const now = this.now();
    const jobId = identity?.jobId ?? `job_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const executionId = executionIdFor("job", resolve(cwd), jobId);
    if (budgetBinding)
      await new ExecutionBudgetLedger(cwd, budgetBinding.owner, true, budgetBinding.nodeId).reserve(
        "job",
        budgetBinding.owner,
        jobId,
      );
    const admittedRoot = operatorExecutionMode() === "required" ? await realpath(cwd) : undefined;
    if (admittedRoot) {
      // Resolve only a workspace-relative path after lexical containment checks;
      // then reject symlinks whose canonical destination leaves that workspace.
      executionCwd = await realpath(join(admittedRoot, executionRelative));
      if (!isWithin(admittedRoot, executionCwd))
        throw new Error("Job execution cwd escapes the workspace");
    }
    const admission = conversation
      ? await skillResourcePolicy(
          await workspacePolicy(
            cwd,
            baseEnvironment.PI_SCIENCE_ENVIRONMENT_REVISION_ID,
            "analysis",
            conversation.sessionId,
            conversation.signal,
          ),
          conversation.skillDirectories,
        )
      : admittedRoot
        ? identifyPolicy({
            ...(await workspacePolicy(
              admittedRoot,
              baseEnvironment.PI_SCIENCE_ENVIRONMENT_REVISION_ID,
            )),
            cwd: executionCwd,
          })
        : undefined;
    if (
      conversation &&
      (admission?.id !== conversation.policyId || conversation.deadline <= Date.now())
    )
      throw new JobRequestError(
        "Bash authorization or execution deadline changed before submission",
      );
    conversation?.signal.throwIfAborted();
    const ownership = this.leases.createOwnership(now);
    const record: JobRecord = {
      job_id: jobId,
      execution_id: executionId,
      command,
      cwd,
      ...(executionCwd !== resolve(cwd) ? { execution_cwd: executionCwd } : {}),
      surface,
      status: "pending",
      created_at: new Date(now).toISOString(),
      stdout: "",
      stderr: "",
      artifact_ids: [],
      environment: {
        ...(identity ? { request_digest: identity.digest } : {}),
        ...(budgetBinding
          ? {
              budget_owner: budgetBinding.owner,
              ...(budgetBinding.nodeId ? { budget_node: budgetBinding.nodeId } : {}),
            }
          : {}),
        platform: process.platform,
        node: process.version,
        prefix: baseEnvironment.PI_SCIENCE_ENVIRONMENT_PREFIX,
        revision: baseEnvironment.PI_SCIENCE_ENVIRONMENT_REVISION_ID,
        npm_prefix: environment.npm_config_prefix,
        ...(admission?.mode === "required"
          ? {
              sandbox: SANDBOX_RUNTIME,
              sandbox_policy_id: admission.id,
              execution_mode: "required",
            }
          : { execution_mode: "trusted-host" }),
      },
      requirement,
      ownership,
    };
    const executionInput: StartExecutionInput = {
      execution_id: executionId,
      kind: "job",
      surface: executionSurface(surface),
      producer: "node-job-coordinator",
      created_at: record.created_at,
      correlation: correlationFrom(body, jobId),
      request: {
        ...(conversation
          ? {
              tool: "bash",
              description: body.description,
              background: true,
              foreground_wait_until: conversation.waitSeconds
                ? Date.now() + conversation.waitSeconds * 1000
                : 0,
            }
          : {}),
        command: redactCommand(command),
        cwd: record.execution_cwd ?? record.cwd,
        requirement,
      },
      runtime: record.environment,
    };
    try {
      if (this.repository) await this.save(record, executionInput);
      else {
        await this.executions.start(cwd, executionInput);
        await this.save(record);
      }
    } catch (error) {
      this.leases.release(ownership);
      if (!this.repository)
        await this.executions
          .finish(cwd, executionId, {
            status: "failed",
            producer: "node-job-coordinator",
            result: { error: String(error) },
          })
          .catch(() => undefined);
      throw error;
    }
    const task = this.run(record, environment, conversation, admission);
    this.jobs.set(record.job_id, task);
    if (conversation)
      this.conversationJobs.set(record.job_id, {
        cwd: workspaceIdentity(cwd),
        sessionId: conversation.sessionId,
      });
    void task
      .catch(() => undefined)
      .finally(() => {
        if (this.jobs.get(record.job_id) === task) {
          this.conversationJobs.delete(record.job_id);
          this.jobs.delete(record.job_id);
        }
      });
    return record;
  }

  async list(cwd: string, limit: number): Promise<JobRecord[]> {
    if (this.repository) {
      const records = await this.repository.list(cwd, limit);
      return Promise.all(records.map((record) => this.healOrphan(record)));
    }
    let names: string[];
    try {
      names = await readdir(this.jobsDir(cwd));
    } catch {
      return [];
    }
    const records: JobRecord[] = [];
    for (const name of names.filter((item) => item.endsWith(".json"))) {
      const record = await readJson<JobRecord | null>(join(this.jobsDir(cwd), name), null);
      if (record) records.push(await this.healOrphan(record));
    }
    return records.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit);
  }

  async hasActive(cwd: string): Promise<boolean> {
    return (await this.list(cwd, Number.MAX_SAFE_INTEGER)).some((record) =>
      ["pending", "running"].includes(record.status),
    );
  }

  async get(cwd: string, id: string): Promise<JobRecord | null> {
    if (this.repository) {
      const record = await this.repository.get(cwd, id);
      return record ? this.healOrphan(record) : null;
    }
    const record = await readJson<JobRecord | null>(this.jobPath(cwd, id), null);
    return record ? this.healOrphan(record) : null;
  }
  private conversationJobIds(cwd: string, sessionId: string) {
    const workspace = workspaceIdentity(cwd);
    return [...this.conversationJobs]
      .filter(([, owner]) => owner.cwd === workspace && owner.sessionId === sessionId)
      .map(([id]) => id);
  }

  hasConversationBash(cwd: string, sessionId: string): boolean {
    return this.conversationJobIds(cwd, sessionId).length > 0;
  }

  async cancelConversationBash(cwd: string, sessionId: string): Promise<void> {
    await Promise.all(
      this.conversationJobIds(cwd, sessionId).map(async (id) => {
        await this.cancel(cwd, id);
        await this.waitForCompletion(id);
      }),
    );
  }

  async waitForCompletion(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    await job.catch(() => undefined);
    if (this.jobs.get(id) === job) this.conversationJobs.delete(id);
  }

  async logs(cwd: string, id: string) {
    const record = await this.get(cwd, id);
    return record
      ? {
          job_id: record.job_id,
          ...(this.processes.output(id) ?? {
            stdout: record.stdout,
            stderr: record.stderr,
            stdout_truncated: record.stdout_truncated === true,
            stderr_truncated: record.stderr_truncated === true,
          }),
        }
      : null;
  }
  async cancel(cwd: string, id: string): Promise<JobRecord | null> {
    this.cancelled.add(id);
    const child = this.processes.get(id);
    if (child) this.processes.terminate(child);
    if (this.repository) {
      const cancelled = await this.repository.locked(id, async () => {
        const current = await this.repository!.get(cwd, id);
        if (!current) {
          this.cancelled.delete(id);
          return null;
        }
        if (isTerminal(current.status)) {
          if (current.status !== "cancelled") this.cancelled.delete(id);
          return current;
        }
        const diagnostic =
          !child && current.status === "running"
            ? `cancellation cleanup: ${current.ownership?.child ? this.reapOrphanChild(current.ownership) : "no persisted child identity was available; no process was signalled"}`
            : undefined;
        return this.repository!.cancel(cwd, id, this.now(), diagnostic);
      });
      if (cancelled) await this.finishExecution(cancelled);
      return cancelled;
    }
    const path = this.jobPath(cwd, id);
    const cancelled = await withFileWriteLock(path, async () => {
      const record = await readJson<JobRecord | null>(path, null);
      if (!record) {
        this.cancelled.delete(id);
        return null;
      }
      if (isTerminal(record.status)) {
        if (record.status !== "cancelled") this.cancelled.delete(id);
        return record;
      }
      if (!child && record.status === "running") {
        const cleanup = record.ownership?.child
          ? this.reapOrphanChild(record.ownership)
          : "no persisted child identity was available; no process was signalled";
        const note = `cancellation cleanup: ${cleanup}`;
        record.stderr = record.stderr ? `${record.stderr}\n${note}` : note;
      }
      Object.assign(record, transitionJobStatus(record, "cancelled"));
      record.ended_at = new Date(this.now()).toISOString();
      await writeJsonAtomic(path, record);
      return record;
    });
    if (cancelled) await this.finishExecution(cancelled);
    return cancelled;
  }
  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
    await this.reconciling;
    for (const id of this.jobs.keys()) this.cancelled.add(id);
    await this.processes.shutdown();
    await Promise.allSettled([...this.jobs.values()]);
    this.leases.stopAllHeartbeats();
  }

  private async rememberWorkspace(workspace: string): Promise<void> {
    const cwd = resolve(workspace);
    const key = createHash("sha256").update(cwd).digest("hex");
    await writeJsonAtomic(configPath(join("job-workspaces", `${key}.json`)), cwd);
  }

  private async persistedWorkspaces(): Promise<string[]> {
    if (this.repository) return [];
    const root = configPath("job-workspaces");
    let names: string[];
    try {
      names = await readdir(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const paths: string[] = [];
    for (const name of names.filter((name) => name.endsWith(".json"))) {
      const cwd = await readJson<unknown>(join(root, name), null);
      if (typeof cwd === "string" && isAbsolute(cwd)) paths.push(cwd);
    }
    return paths;
  }

  private jobsDir(cwd: string) {
    return join(metadataRoot(cwd), "jobs");
  }
  private jobPath(cwd: string, id: string) {
    if (!/^job_[A-Za-z0-9]{16}$/.test(id)) throw new Error("Invalid job id");
    const root = resolve(this.jobsDir(cwd));
    const target = resolve(root, `${id}.json`);
    const rel = relative(root, target);
    if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("Job path escapes the workspace");
    return target;
  }
  private async save(record: JobRecord, executionInput?: StartExecutionInput) {
    if (this.repository) {
      await this.repository.save(record, executionInput);
      return;
    }
    // Register before persisting the first job so a crash cannot hide durable work.
    await this.rememberWorkspace(record.cwd);
    await writeJsonAtomic(this.jobPath(record.cwd, record.job_id), record);
  }
  private async readCurrent(record: JobRecord): Promise<JobRecord | null> {
    if (this.repository) return this.repository.get(record.cwd, record.job_id);
    return readJson<JobRecord | null>(this.jobPath(record.cwd, record.job_id), null);
  }
  private async persistHeartbeat(
    record: JobRecord,
    ownership: JobOwnership,
    now: number,
  ): Promise<JobRecord | null> {
    if (this.repository) return this.repository.heartbeat(record, ownership, now);
    const path = this.jobPath(record.cwd, record.job_id);
    return withFileWriteLock(path, async () => {
      const current = await readJson<JobRecord | null>(path, null);
      if (
        !current ||
        !isNonterminal(current.status) ||
        !this.ownershipMatches(current.ownership, ownership)
      )
        return current;
      current.ownership = {
        ...ownership,
        heartbeat_at: new Date(now).toISOString(),
        lease_expires_at: new Date(
          now +
            Math.max(
              100,
              Date.parse(ownership.lease_expires_at) - Date.parse(ownership.heartbeat_at),
            ),
        ).toISOString(),
      };
      await writeJsonAtomic(path, current);
      return current;
    });
  }
  private ownershipMatches(
    left: JobOwnership | undefined,
    right: JobOwnership | undefined,
  ): boolean {
    return this.leases.matches(left, right);
  }
  private reapOrphanChild(ownership: JobOwnership): string {
    if (!ownership.child)
      return "no persisted child identity was available; no process was signalled";
    if (
      ownership.child.ownership_generation !== ownership.generation ||
      ownership.child.ownership_token !== ownership.token
    )
      return "persisted child identity failed ownership fencing; no process was signalled";
    const result = this.hooks.reapChild?.(ownership.child) ?? this.processes.reap(ownership.child);
    if (result === "reaped")
      return `verified orphan child/process group ${ownership.child.pid} was reaped`;
    if (result === "missing")
      return `persisted orphan child ${ownership.child.pid} was already gone`;
    if (result === "identity-mismatch")
      return `persisted child PID ${ownership.child.pid} was reused; no process was signalled`;
    return `child identity for PID ${ownership.child.pid} could not be verified on ${ownership.child.platform}; no process was signalled and manual cleanup may be required`;
  }
  private async healOrphan(record: JobRecord): Promise<JobRecord> {
    // Jobs are authoritative; Execution is an idempotent query projection.
    // Retrying on terminal reads also repairs crashes between the two writes.
    if (isTerminal(record.status)) {
      await this.finishExecution(record);
      return record;
    }
    if (this.jobs.has(record.job_id)) return record;
    if (this.repository) {
      const now = this.now();
      if (!this.leases.shouldHeal(record, now)) return record;
      const note = this.leases.orphanDiagnostic(record, (ownership) =>
        this.reapOrphanChild(ownership),
      );
      const healed = await this.repository.heal(record, now, note);
      if (healed && isTerminal(healed.status)) await this.finishExecution(healed);
      return healed ?? record;
    }
    const path = this.jobPath(record.cwd, record.job_id);
    const healed = await withFileWriteLock(path, async () => {
      const current = await readJson<JobRecord | null>(path, null);
      if (!current || !isNonterminal(current.status) || this.jobs.has(current.job_id))
        return current ?? record;
      const now = this.now();
      if (!this.leases.shouldHeal(current, now)) return current;
      const note = this.leases.orphanDiagnostic(current, (ownership) =>
        this.reapOrphanChild(ownership),
      );
      Object.assign(current, transitionJobStatus(current, "failed"));
      current.return_code = null;
      current.ended_at = new Date(now).toISOString();
      current.stderr = current.stderr ? `${current.stderr}\n${note}` : note;
      await writeJsonAtomic(path, current);
      return current;
    });
    if (isTerminal(healed.status)) await this.finishExecution(healed);
    return healed;
  }
  private async run(
    record: JobRecord,
    environment: NodeJS.ProcessEnv,
    conversation?: ConversationBashJob,
    admittedPolicy?: Awaited<ReturnType<typeof workspacePolicy>>,
  ): Promise<void> {
    const path = this.jobPath(record.cwd, record.job_id);
    if (this.cancelled.has(record.job_id)) {
      const cancelled = this.repository
        ? await this.repository.cancel(record.cwd, record.job_id, this.now())
        : (Object.assign(record, transitionJobStatus(record, "cancelled")),
          (record.ended_at = new Date(this.now()).toISOString()),
          await this.save(record),
          record);
      if (cancelled) Object.assign(record, cancelled);
      await this.finishExecution(record);
      this.cancelled.delete(record.job_id);
      this.leases.release(record.ownership);
      return;
    }
    let enteredRunning = false;
    try {
      if (this.repository) {
        const current = await this.repository.transitionToRunning(record, this.now());
        if (
          !current ||
          isTerminal(current.status) ||
          !this.ownershipMatches(current.ownership, record.ownership)
        ) {
          if (current) Object.assign(record, current);
          enteredRunning = false;
        } else {
          Object.assign(record, current);
          enteredRunning = true;
        }
      } else
        enteredRunning = await withFileWriteLock(path, async () => {
          const current = await readJson<JobRecord | null>(path, null);
          if (
            !current ||
            isTerminal(current.status) ||
            !this.ownershipMatches(current.ownership, record.ownership)
          ) {
            if (current) Object.assign(record, current);
            return false;
          }
          Object.assign(current, transitionJobStatus(current, "running"));
          current.started_at = new Date(this.now()).toISOString();
          Object.assign(record, current);
          await writeJsonAtomic(path, current);
          return true;
        });
    } catch (error) {
      this.leases.release(record.ownership);
      throw error;
    }
    if (!enteredRunning) {
      this.leases.release(record.ownership);
      return;
    }
    this.leases.startHeartbeat(
      record,
      (current) => this.readCurrent(current),
      (current, ownership, now) => this.persistHeartbeat(current, ownership, now),
    );
    let child: ChildProcess | undefined;
    let spawnedProcess: SpawnedJobProcess | undefined;
    let sandbox: PreparedSandbox | undefined;
    let before: Awaited<ReturnType<typeof snapshotSandboxOutputs>> | undefined;
    let observedPaths: string[] = [];
    let activity: Awaited<ReturnType<typeof beginWorkspaceExecution>> | undefined;
    let stopBudgetWatch: (() => Promise<void>) | undefined;
    let budgetFailure: Error | undefined;
    let budgetDeadline = conversation?.deadline ?? Infinity;
    try {
      await this.hooks.beforeSpawn?.(record);
      if (this.cancelled.has(record.job_id)) {
        Object.assign(record, transitionJobStatus(record, "cancelled"));
        return;
      }
      if (typeof record.environment.budget_owner === "string") {
        const ledger = new ExecutionBudgetLedger(
          record.cwd,
          record.environment.budget_owner,
          true,
          typeof record.environment.budget_node === "string"
            ? record.environment.budget_node
            : undefined,
        );
        const budget = await ledger.status();
        budgetDeadline = budget.deadline;
        if (budget.cancelled) {
          budgetFailure = new Error("Execution task cancelled");
          throw budgetFailure;
        }
        stopBudgetWatch = watchExecutionDeadline(ledger, (error) => {
          budgetFailure = error;
          this.processes.terminate(record.job_id);
        });
      }
      if (conversation && record.execution_id) {
        const id = record.execution_id;
        stopBudgetWatch = watchExecutionDeadline(
          new ExecutionBudgetLedger(record.cwd, conversation.operationId, true),
          (error) => {
            budgetFailure = error;
            this.processes.terminate(record.job_id);
          },
          () => conversation.isForegroundWaiting(id),
        );
      }
      const validateExecutionMode = () => {
        if (this.closing) throw new Error("Job coordinator is shutting down");
        if (budgetFailure) throw budgetFailure;
        if (budgetDeadline <= Date.now()) {
          budgetFailure = new Error("Execution time budget exhausted");
          throw budgetFailure;
        }
        if (record.environment.execution_mode !== operatorExecutionMode())
          throw new Error("Job execution mode changed after admission; resubmit the job");
      };
      validateExecutionMode();
      activity = await beginWorkspaceExecution(record.cwd);
      if (conversation && admittedPolicy) {
        const revision =
          typeof record.environment.revision === "string" ? record.environment.revision : undefined;
        const current = await skillResourcePolicy(
          await workspacePolicy(record.cwd, revision, "analysis", conversation.sessionId),
          conversation.skillDirectories,
        );
        if (current.id !== admittedPolicy.id)
          throw new Error("Bash sandbox policy changed after admission");
        before = await snapshotSandboxOutputs(record.cwd, admittedPolicy);
      }
      if (record.environment.execution_mode === "required") {
        const root = await realpath(record.cwd);
        const cwd = await canonicalDirectory(await realpath(record.execution_cwd ?? record.cwd));
        if (!isWithin(root, cwd)) throw new Error("Job execution cwd escapes the workspace");
        const policy =
          conversation && admittedPolicy
            ? admittedPolicy
            : identifyPolicy({
                ...(await workspacePolicy(
                  root,
                  typeof record.environment.revision === "string"
                    ? record.environment.revision
                    : undefined,
                )),
                cwd,
              });
        if (policy.id !== record.environment.sandbox_policy_id)
          throw new Error("Job sandbox policy changed after admission");
        const dependencies = [
          ...bashDependencies(),
          process.execPath,
          ...(typeof record.environment.prefix === "string" ? [record.environment.prefix] : []),
        ];
        // Surface labels and request environment variables cannot select a
        // broader role, dependency prefix or execution mode.
        const scopedEnvironment = Object.fromEntries(
          Object.entries(environment).filter(
            (entry): entry is [string, string] =>
              entry[1] !== undefined &&
              !/^(?:PI_SCIENCE_(?:SANDBOX_.*|EXECUTION_MODE|INTERNAL_TOKEN)|NODE_OPTIONS|LD_PRELOAD|DYLD_.*)$/.test(
                entry[0],
              ),
          ),
        );
        sandbox = await prepareSandbox(
          policy,
          record.command,
          dependencies,
          Math.max(
            1,
            Math.floor(
              Math.min(
                Number(record.requirement.timeout_seconds ?? 3600),
                (budgetDeadline - Date.now()) / 1000,
              ),
            ),
          ),
          undefined,
          undefined,
          scopedEnvironment,
          conversation ? { cwd: record.cwd, sessionId: conversation.sessionId } : undefined,
        );
      }
      const command = sandbox ? [process.execPath, launcherPath, sandbox.manifest] : record.command;
      const launchCommand =
        process.platform === "win32"
          ? command
          : [
              "/bin/sh",
              "-c",
              `${workspaceWriterGuard(activity.handle)}\nexec "$@"`,
              "workspace-job",
              ...command,
            ];
      const launchEnvironment = sandbox?.env ?? environment;
      const spawned = this.repository
        ? await this.repository.locked(record.job_id, async () => {
            const current = await this.repository!.get(record.cwd, record.job_id);
            if (
              !current ||
              isTerminal(current.status) ||
              !this.ownershipMatches(current.ownership, record.ownership)
            ) {
              if (current) Object.assign(record, current);
              return false;
            }
            await this.hooks.testBeforeAuthorizedSpawn?.(record);
            if (this.cancelled.has(record.job_id)) {
              Object.assign(record, transitionJobStatus(record, "cancelled"));
              return false;
            }
            validateExecutionMode();
            spawnedProcess = this.processes.spawn(
              record.job_id,
              launchCommand,
              record.execution_cwd ?? record.cwd,
              launchEnvironment,
              Math.max(
                1,
                Math.floor(
                  Math.min(
                    Number(record.requirement.timeout_seconds ?? 3600),
                    (budgetDeadline - Date.now()) / 1000,
                  ),
                ),
              ) * 1000,
            );
            child = spawnedProcess.child;
            if (process.platform === "win32" && child.pid)
              await activity?.bindWriter(child.pid, false);
            const updatedOwnership = {
              ...current.ownership!,
              child: {
                ...spawnedProcess.identity,
                ownership_generation: current.ownership!.generation,
                ownership_token: current.ownership!.token,
              },
            };
            record.ownership = updatedOwnership;
            const durable = await this.repository!.setChild(record, updatedOwnership, this.now());
            if (
              !durable ||
              durable.status === "cancelled" ||
              !this.ownershipMatches(durable.ownership, updatedOwnership)
            ) {
              this.processes.terminate(child);
              if (durable) Object.assign(record, durable);
              return false;
            }
            Object.assign(record, durable);
            return true;
          })
        : await withFileWriteLock(path, async () => {
            const current = await readJson<JobRecord | null>(path, null);
            if (
              !current ||
              isTerminal(current.status) ||
              !this.ownershipMatches(current.ownership, record.ownership)
            ) {
              if (current) Object.assign(record, current);
              return false;
            }
            // Test-only deterministic barrier. Production callers cannot inject work
            // into this spawn-authorization critical section.
            await this.hooks.testBeforeAuthorizedSpawn?.(record);
            // spawn() returns synchronously. Authorization, process creation, durable
            // child identity and local registration therefore share one per-job
            // critical section; another coordinator cannot cancel between them.
            validateExecutionMode();
            spawnedProcess = this.processes.spawn(
              record.job_id,
              launchCommand,
              record.execution_cwd ?? record.cwd,
              launchEnvironment,
              Math.max(
                1,
                Math.floor(
                  Math.min(
                    Number(record.requirement.timeout_seconds ?? 3600),
                    (budgetDeadline - Date.now()) / 1000,
                  ),
                ),
              ) * 1000,
            );
            child = spawnedProcess.child;
            if (process.platform === "win32" && child.pid)
              await activity?.bindWriter(child.pid, false);
            current.ownership = {
              ...current.ownership!,
              child: {
                ...spawnedProcess.identity,
                ownership_generation: current.ownership!.generation,
                ownership_token: current.ownership!.token,
              },
            };
            record.ownership = current.ownership;
            await writeJsonAtomic(path, current);
            return true;
          });
      if (!spawned || !child || !spawnedProcess) return;
      if (this.cancelled.has(record.job_id) || budgetFailure) this.processes.terminate(child);
      const result = await spawnedProcess.result;
      record.stdout = result.stdout;
      record.stderr = [result.stderr, budgetFailure?.message].filter(Boolean).join("\n");
      record.stdout_truncated = result.stdout_truncated;
      record.stderr_truncated = result.stderr_truncated;
      record.return_code = result.code;
      const nextStatus = budgetFailure
        ? /time budget exhausted/.test(budgetFailure.message)
          ? "timed_out"
          : "cancelled"
        : this.cancelled.has(record.job_id)
          ? "cancelled"
          : result.timed_out
            ? "timed_out"
            : result.code === 0
              ? "succeeded"
              : "failed";
      Object.assign(record, transitionJobStatus(record, nextStatus));
    } catch (error) {
      if (child) this.processes.terminate(child);
      if (this.cancelled.has(record.job_id))
        Object.assign(record, transitionJobStatus(record, "cancelled"));
      else {
        Object.assign(
          record,
          transitionJobStatus(
            record,
            budgetFailure
              ? /time budget exhausted/.test(budgetFailure.message)
                ? "timed_out"
                : "cancelled"
              : "failed",
          ),
        );
        record.stderr = String(error).slice(-100_000);
      }
    } finally {
      // Keep the in-process ownership proof until the terminal state is
      // durably written. Otherwise another coordinator can observe the still
      // running record in the small window after the child exits, conclude
      // that its expired lease is orphaned, and fence a healthy completion.
      await stopBudgetWatch?.();
      this.leases.stopHeartbeat(record.job_id);
      record.ended_at = new Date(this.now()).toISOString();
      this.processes.forget(record.job_id);
      try {
        if (
          conversation &&
          before &&
          admittedPolicy &&
          record.status !== "cancelled" &&
          !this.cancelled.has(record.job_id)
        ) {
          try {
            const after = await snapshotSandboxOutputs(record.cwd, admittedPolicy);
            const diff = after
              ? diffWorkspaceSnapshots(before, after)
              : { created: [], modified: [] };
            // This diff is workspace-wide evidence, so it carries no execution attribution.
            observedPaths = [...diff.created, ...diff.modified].map((entry) => entry.path);
          } catch (error) {
            this.log("Background Bash output capture failed", {
              job_id: record.job_id,
              error: String(error),
            });
          }
        }
        await this.hooks.beforeTerminalSave?.(record);
        if (this.repository) {
          await this.repository.locked(record.job_id, async () => {
            const current = await this.repository!.getById(record.job_id);
            const terminal = current && isTerminal(current.status);
            const ownsCurrent = this.ownershipMatches(current?.ownership, record.ownership);
            const durable =
              current?.status === "cancelled"
                ? await this.repository!.updateCancelledDiagnostic(
                    {
                      ...record,
                      status: "cancelled",
                      ended_at: current.ended_at ?? record.ended_at,
                      ownership: current.ownership,
                      stderr: mergeDiagnosticText(record.stderr, current.stderr),
                    },
                    this.now(),
                  )
                : terminal || !ownsCurrent
                  ? (current ?? record)
                  : await this.repository!.saveTerminal(record, this.now());
            Object.assign(record, durable ?? current ?? record);
          });
        } else
          await withFileWriteLock(path, async () => {
            const current = await readJson<JobRecord | null>(path, null);
            const terminal = current && isTerminal(current.status);
            const ownsCurrent = this.ownershipMatches(current?.ownership, record.ownership);
            const durable =
              current?.status === "cancelled"
                ? {
                    ...record,
                    status: "cancelled" as const,
                    ended_at: current.ended_at ?? record.ended_at,
                    ownership: current.ownership,
                    stderr: mergeDiagnosticText(record.stderr, current.stderr),
                  }
                : terminal || !ownsCurrent
                  ? (current ?? record)
                  : record;
            await writeJsonAtomic(path, durable);
            Object.assign(record, durable);
          });
      } finally {
        this.leases.release(record.ownership);
        this.cancelled.delete(record.job_id);
        try {
          await sandbox?.cleanup();
        } finally {
          await activity?.close();
        }
      }
      await this.finishExecution(record);
      if (conversation) await conversation.onComplete(record, observedPaths);
    }
  }

  private async finishExecution(record: JobRecord): Promise<void> {
    if (this.repository) return;
    if (!isTerminal(record.status)) return;
    const executionId =
      record.execution_id ?? executionIdFor("job", resolve(record.cwd), record.job_id);
    const status =
      record.status === "succeeded"
        ? "succeeded"
        : record.status === "cancelled"
          ? "cancelled"
          : record.status === "timed_out"
            ? "timed_out"
            : "failed";
    const input = {
      authoritative_job_id: record.job_id,
      status,
      producer: "node-job-coordinator",
      ended_at: record.ended_at,
      result: {
        exit_code: record.return_code ?? null,
        stdout_preview: record.stdout.slice(-64_000),
        stderr_preview: record.stderr.slice(-64_000),
      },
    } as const;
    try {
      if ((await this.executions.finish(record.cwd, executionId, input)) === null) {
        await this.executions.start(record.cwd, {
          execution_id: executionId,
          kind: "job",
          surface: executionSurface(record.surface),
          producer: "node-job-coordinator",
          created_at: record.created_at,
          correlation: { job_id: record.job_id },
          request: {
            command: redactCommand(record.command),
            cwd: record.execution_cwd ?? record.cwd,
            requirement: record.requirement,
          },
          runtime: record.environment,
        });
        await this.executions.finish(record.cwd, executionId, input);
      }
    } catch (error) {
      this.log("File-backed Job execution projection failed; recovery will retry", {
        job_id: record.job_id,
        execution_id: executionId,
        error: String(error),
      });
    }
  }
}

function executionSurface(surface: string): "local" | "ssh" | "hpc" | "research" {
  if (surface === "ssh" || surface.startsWith("ssh:")) return "ssh";
  if (surface === "hpc" || surface.startsWith("hpc:")) return "hpc";
  if (surface.startsWith("research")) return "research";
  return "local";
}

function correlationFrom(body: Record<string, unknown>, jobId: string) {
  const result: Record<string, string> = { job_id: jobId };
  for (const key of [
    "session_id",
    "turn_id",
    "message_id",
    "run_id",
    "operation_id",
    "tool_call_id",
    "loop_id",
    "candidate_id",
    "parent_execution_id",
    "request_id",
  ] as const) {
    if (typeof body[key] === "string" && body[key]) result[key] = body[key];
  }
  return result;
}

function redactCommand(command: string[]): string[] {
  const result = command.slice();
  for (let index = 0; index < result.length; index += 1) {
    const value = result[index] ?? "";
    if (
      /^--?(?:api[-_]?key|token|secret|password|authorization|credential)$/i.test(value) &&
      index + 1 < result.length
    ) {
      result[index + 1] = "[redacted]";
    } else if (/^--?(?:api[-_]?key|token|secret|password|authorization|credential)=/i.test(value)) {
      result[index] = `${value.slice(0, value.indexOf("=") + 1)}[redacted]`;
    }
  }
  return result;
}

function mergeDiagnosticText(runner: string, durable: string): string {
  if (!runner) return durable;
  if (!durable || runner === durable || runner.includes(durable)) return runner;
  if (durable.includes(runner)) return durable;
  return `${runner}\n${durable}`;
}

export function parseCommand(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== "string") return [];
  const tokens: string[] = [];
  let token = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote === '"') {
      if (character === '"') {
        quote = null;
        inToken = true;
        continue;
      }
      if (character === "\\") {
        const next = value[index + 1];
        if (next === "\\" || next === '"' || next === "'") {
          token += next;
          index += 1;
        } else token += character;
      } else token += character;
      inToken = true;
      continue;
    }
    if (quote === "'") {
      if (character === "'") {
        quote = null;
        inToken = true;
        continue;
      }
      token += character;
      inToken = true;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      inToken = true;
      continue;
    }
    if (character === "\\") {
      const next = value[index + 1];
      if (next !== undefined && (next === "\\" || next === '"' || next === "'")) {
        token += next;
        index += 1;
      } else token += character;
      inToken = true;
      continue;
    }
    const isWhitespace =
      character === " " ||
      character === "\t" ||
      character === "\n" ||
      character === "\r" ||
      character === "\v" ||
      character === "\f";
    if (isWhitespace) {
      if (inToken) {
        tokens.push(token);
        token = "";
        inToken = false;
      }
      continue;
    }
    token += character;
    inToken = true;
  }
  if (inToken) tokens.push(token);
  return tokens;
}

function canonicalRequest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRequest);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalRequest(item)]),
    );
  return value;
}
