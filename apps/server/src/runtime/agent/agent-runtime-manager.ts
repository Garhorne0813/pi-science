import type { HandleBackgroundExecution } from "./agent-runtime-client.js";
import { workspaceIdentity } from "./workspace-session-identity.js";
import { pathIsInside } from "../../support/platform-utils.js";
import {
  withWorkspaceAdmission,
  WorkspaceLifecycleBusyError,
} from "../workspace/workspace-lifecycle.js";
import { join, resolve } from "node:path";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import { metadataRoot } from "../../storage/persistence.js";
import { AgentCoreRuntimeClient, type HandleEnvironmentOperation } from "./agent-runtime-client.js";
import { AgentRuntimeCapacityError } from "./agent-runtime-errors.js";
import type { AgentRuntimeStartOptions } from "./worker/protocol.js";
import { legacyCandidateSelection } from "../../skill-adapters/legacy-auto-research.js";
import { bindSubagentDispatch } from "./subagent-dispatch.js";

// Includes pending starts and workers belonging to every app-owned manager.
const capacity = new Set<symbol>();
const processOwners = new Map<string, symbol>();
const workspaceRuntimes = new Map<
  AgentCoreRuntimeClient,
  {
    manager: AgentRuntimeManager;
    key: string;
    hasActiveTasks: (includeNotifications?: boolean) => boolean;
  }
>();
function workerLimit(): number {
  const value = Number(process.env.PI_SCIENCE_AGENT_MAX_WORKERS ?? 16);
  return Number.isSafeInteger(value) && value > 0 ? value : 16;
}

function sessionKey(cwd: string, sessionId: string): string {
  return `${resolve(cwd)}\0${sessionId}`;
}

export function hasAgentWorkerOwner(cwd: string, sessionId: string): boolean {
  return processOwners.has(sessionKey(workspaceIdentity(cwd), sessionId));
}

function idleTimeoutMs(): number {
  const raw = process.env.PI_SCIENCE_IDLE_RUNTIME_MS;
  if (raw === undefined || raw === "") return 30 * 60_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Called under exclusive lifecycle admission, including hidden workers owned by other managers. */
export async function hasActiveWorkspaceRuntimes(cwd: string): Promise<boolean> {
  for (const [runtime, owner] of workspaceRuntimes) {
    if (!pathIsInside(workspaceIdentity(cwd), workspaceIdentity(runtime.cwd), true)) continue;
    if (owner.hasActiveTasks()) return true;
    if (runtime.isClosed) continue;
    const state = await runtime.sendCommand("get_state").catch(() => null);
    const data = state?.data;
    if (
      !state?.success ||
      !data ||
      data.busy ||
      data.pendingInteraction ||
      (Array.isArray(data.queues) && data.queues.length > 0)
    )
      return true;
  }
  return false;
}
export async function closeIdleWorkspaceRuntimes(cwd: string): Promise<void> {
  for (const [runtime, owner] of [...workspaceRuntimes]) {
    if (!pathIsInside(workspaceIdentity(cwd), workspaceIdentity(runtime.cwd), true)) continue;
    if (owner.hasActiveTasks()) throw new WorkspaceLifecycleBusyError();
    if (runtime.isClosed) continue;
    await owner.manager.stop(owner.key);
    if (!runtime.isClosed) throw new WorkspaceLifecycleBusyError();
  }
}

/** Includes delegated and hidden workers as well as conversation sessions. */
export async function retireMcpConnectorRuntimes(connectorId: string, cwd?: string): Promise<void> {
  const workspace = cwd === undefined ? undefined : workspaceIdentity(cwd);
  const workers = [...workspaceRuntimes].filter(
    ([runtime]) => workspace === undefined || workspaceIdentity(runtime.cwd) === workspace,
  );
  const results = await Promise.allSettled(
    workers.map(async ([runtime, owner]) => {
      if (!runtime.isClosed) {
        const result = await runtime
          .sendCommand("retire_connector", { connectorId }, 5_000)
          .catch(() => null);
        if (result?.success) return;
      }
      // An IPC timeout or a failed transport close cannot acknowledge revocation.
      await owner.manager.stop(owner.key);
      if (!runtime.isClosed) throw new Error("Could not retire MCP connector in its worker");
    }),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

type IdleRetirementHandler = (
  runtime: AgentCoreRuntimeClient,
  retireIfIdle: (beforeShutdown?: () => boolean) => Promise<void>,
) => Promise<void>;

/** Owns one child process per durable session and deduplicates concurrent opens. */
export class AgentRuntimeManager {
  constructor(
    private readonly onWorkerExit?: (cwd: string, sessionId: string) => Promise<void>,
    private readonly executionDatabasePath?: string,
    private readonly handleEnvironment?: HandleEnvironmentOperation,
    private readonly handleBackgroundBash?: HandleBackgroundExecution,
  ) {}
  private readonly retirements = new Map<
    string,
    { runtime: AgentCoreRuntimeClient; drain?: () => Promise<void>; idle?: boolean }
  >();
  private readonly pendingStops = new Map<string, Promise<void>>();
  private readonly runtimes = new Map<string, AgentCoreRuntimeClient>();
  private readonly pendingStarts = new Map<string, Promise<AgentCoreRuntimeClient>>();
  private readonly owners = new Map<string, string>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private readonly dispatchDrains = new Map<AgentCoreRuntimeClient, () => Promise<void>>();

  private idleRetirementHandler?: IdleRetirementHandler;

  configureIdleRetirement(handler: IdleRetirementHandler): void {
    this.idleRetirementHandler = handler;
  }

  // Reopening must wait until the old worker's capabilities are revoked, even
  // after the exit listener has removed it from the live session map.
  finishIdleRetirement(cwd: string, sessionId: string): Promise<void> | undefined {
    if (!this.retirements.size) return;
    const identity = sessionKey(workspaceIdentity(cwd), sessionId);
    for (const [key, { idle, runtime }] of this.retirements) {
      if (idle && sessionKey(runtime.cwd, runtime.sessionId) === identity) return this.stop(key);
    }
  }

  async start(key: string, options: AgentRuntimeStartOptions): Promise<AgentCoreRuntimeClient> {
    return withWorkspaceAdmission(options.cwd, () => this.startAdmitted(key, options));
  }

  private async startAdmitted(
    key: string,
    options: AgentRuntimeStartOptions,
  ): Promise<AgentCoreRuntimeClient> {
    const cwd = await validateWorkspaceCwd(options.cwd);
    if (
      this.retirements.has(key) ||
      [...this.retirements.values()].some(
        ({ runtime }) => runtime.cwd === cwd && runtime.sessionId === options.sessionId,
      )
    )
      throw new Error("Previous worker capability revocation must finish before restart");
    const requestedRoot = resolve(options.sessionsRoot);
    const acceptedRoots = [options.cwd, cwd].map((workspace) =>
      join(metadataRoot(workspace), "agent-sessions"),
    );
    if (!acceptedRoots.includes(requestedRoot)) {
      throw new Error("agent sessions root must be workspace-local");
    }
    const ownerKey = options.sessionId ? sessionKey(cwd, options.sessionId) : key;
    const ownedBy = this.owners.get(ownerKey);
    if (ownedBy) {
      const runtime = this.runtimes.get(ownedBy);
      if (runtime && !runtime.isClosed) return runtime;
    }
    const existing = this.runtimes.get(key);
    if (existing && !existing.isClosed) return existing;
    const pending = this.pendingStarts.get(ownerKey);
    if (pending) return pending;
    const started = this.startOnce(
      key,
      { ...options, cwd, sessionsRoot: join(metadataRoot(cwd), "agent-sessions") },
      ownerKey,
    );
    this.pendingStarts.set(ownerKey, started);
    try {
      return await started;
    } finally {
      if (this.pendingStarts.get(ownerKey) === started) this.pendingStarts.delete(ownerKey);
    }
  }

  get(key: string): AgentCoreRuntimeClient | undefined {
    const runtime = this.runtimes.get(key);
    return runtime && !runtime.isClosed ? runtime : undefined;
  }

  async stop(key: string, reason?: "idle"): Promise<void> {
    const pending = this.pendingStops.get(key);
    if (pending) return pending;
    const retirement =
      this.retirements.get(key) ??
      (() => {
        const runtime = this.runtimes.get(key);
        return runtime
          ? { runtime, drain: this.dispatchDrains.get(runtime), idle: reason === "idle" }
          : undefined;
      })();
    if (!retirement) return;
    this.retirements.set(key, retirement);
    const stopped = (async () => {
      await retirement.runtime.shutdown();
      await retirement.drain?.();
      this.forget(key, retirement.runtime);
      this.retirements.delete(key);
    })();
    this.pendingStops.set(key, stopped);
    try {
      await stopped;
    } finally {
      this.pendingStops.delete(key);
    }
  }

  async shutdownAll(): Promise<void> {
    await Promise.allSettled(this.pendingStarts.values());
    const entries = [...this.runtimes.entries()];
    for (const [key, runtime] of entries) this.forget(key, runtime);
    await Promise.allSettled(
      entries.map(async ([, runtime]) => {
        await runtime.shutdown();
        await this.dispatchDrains.get(runtime)?.();
      }),
    );
    await Promise.allSettled([...this.retirements.keys()].map((key) => this.stop(key)));
    await Promise.allSettled([...this.dispatchDrains.values()].map((drain) => drain()));
  }

  get processCount(): number {
    return this.runtimes.size;
  }

  hasActiveTasks(runtime: AgentCoreRuntimeClient, includeNotifications = true): boolean {
    return workspaceRuntimes.get(runtime)?.hasActiveTasks(includeNotifications) ?? false;
  }

  private async startOnce(
    key: string,
    options: AgentRuntimeStartOptions,
    ownerKey: string,
  ): Promise<AgentCoreRuntimeClient> {
    // Typed so the caller can tell a definite pre-dispatch rejection from an
    // ambiguous transport failure. The two need opposite retry treatment.
    if (capacity.size >= workerLimit())
      throw new AgentRuntimeCapacityError("Agent worker capacity limit reached");
    const slot = Symbol(key);
    capacity.add(slot);
    const requestedOwner = options.sessionId
      ? sessionKey(options.cwd, options.sessionId)
      : undefined;
    if (requestedOwner && processOwners.has(requestedOwner)) {
      capacity.delete(slot);
      throw new Error("Agent session is already owned by another manager");
    }
    if (requestedOwner) processOwners.set(requestedOwner, slot);
    let runtime: AgentCoreRuntimeClient;
    try {
      runtime = await AgentCoreRuntimeClient.start(
        {
          ...options,
          executionDatabasePath: this.executionDatabasePath
            ? resolve(this.executionDatabasePath)
            : undefined,
          deferActivation: true,
        },
        undefined,
        this.handleEnvironment,
        this.handleBackgroundBash,
      );
    } catch (error) {
      capacity.delete(slot);
      if (requestedOwner) processOwners.delete(requestedOwner);
      throw error;
    }
    const release = () => {
      capacity.delete(slot);
      for (const [identity, owner] of processOwners)
        if (owner === slot) processOwners.delete(identity);
    };
    runtime.once("exit", release);
    const dispatchDrain = bindSubagentDispatch(this, runtime, options, legacyCandidateSelection, () => {
      runtime.emit("tasksIdle");
    });
    let drained: Promise<void> | undefined;
    const drain = () =>
      (drained ??= (async () => {
        await dispatchDrain();
        await this.onWorkerExit?.(options.cwd, runtime.sessionId);
      })().catch((error) => {
        drained = undefined;
        throw error;
      }));
    this.dispatchDrains.set(runtime, drain);
    runtime.once("exit", () => {
      const done = () => {
        this.dispatchDrains.delete(runtime);
        workspaceRuntimes.delete(runtime);
      };
      void drain().then(done, done);
    });
    const canonical = sessionKey(options.cwd, runtime.sessionId);
    if (processOwners.has(canonical) && processOwners.get(canonical) !== slot) {
      await runtime.shutdown();
      throw new Error("Agent session is already owned by another manager");
    }
    processOwners.set(canonical, slot);
    const otherOwner = this.owners.get(canonical);
    if (otherOwner && otherOwner !== key) {
      await runtime.shutdown();
      throw new Error(`session ${runtime.sessionId} is already owned by another worker`);
    }
    this.runtimes.set(key, runtime);
    workspaceRuntimes.set(runtime, {
      manager: this,
      key,
      hasActiveTasks: (includeNotifications = true) =>
        dispatchDrain.isBusy() ||
        (!runtime.isClosed &&
          (runtime.hasActiveExecutions ||
            (includeNotifications && runtime.hasReadyExecutionNotifications))) ||
        (runtime.isClosed && this.dispatchDrains.has(runtime)),
    });
    this.owners.set(ownerKey, key);
    this.owners.set(canonical, key);
    runtime.once("exit", () => this.forget(key, runtime));
    runtime.on("event", () => this.scheduleIdleCheck(key, runtime));
    this.scheduleIdleCheck(key, runtime);
    if (!options.deferActivation) {
      try {
        const activated = await runtime.sendCommand("activate");
        if (!activated.success) throw new Error(activated.error ?? "Unable to activate worker");
      } catch (error) {
        await this.stop(key);
        throw error;
      }
    }
    return runtime;
  }

  private forget(key: string, runtime: AgentCoreRuntimeClient): void {
    if (this.runtimes.get(key) !== runtime) return;
    this.runtimes.delete(key);
    const timer = this.idleTimers.get(key);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(key);
    for (const [identity, owner] of this.owners) if (owner === key) this.owners.delete(identity);
  }

  private scheduleIdleCheck(key: string, runtime: AgentCoreRuntimeClient): void {
    const prior = this.idleTimers.get(key);
    if (prior) clearTimeout(prior);
    const delay = idleTimeoutMs();
    if (delay <= 0 || runtime.isClosed) {
      this.idleTimers.delete(key);
      return;
    }
    const timer = setTimeout(() => void this.evictIfIdle(key, runtime, timer), delay);
    timer.unref?.();
    this.idleTimers.set(key, timer);
  }

  private async evictIfIdle(
    key: string,
    runtime: AgentCoreRuntimeClient,
    timer: NodeJS.Timeout,
  ): Promise<void> {
    const stillCandidate = () =>
      this.runtimes.get(key) === runtime &&
      !runtime.isClosed &&
      !this.retirements.has(key) &&
      this.idleTimers.get(key) === timer;
    const retireIfIdle = async (beforeShutdown?: () => boolean) => {
      const activity = runtime.idleCheckToken;
      if (!stillCandidate() || activity === undefined) return;
      const state = await runtime.sendCommand("get_state");
      const data = state.data;
      if (
        !stillCandidate() ||
        activity !== runtime.idleCheckToken ||
        !state.success ||
        !data ||
        data.busy ||
        (Array.isArray(data.queues) && data.queues.length > 0) ||
        data.pendingInteraction ||
        this.hasActiveTasks(runtime) ||
        beforeShutdown?.() === false
      )
        return;
      await this.stop(key, "idle");
    };
    if (!stillCandidate()) return;
    try {
      if (this.idleRetirementHandler) await this.idleRetirementHandler(runtime, retireIfIdle);
      else await retireIfIdle();
    } catch {
      // If cleanup failed after exit, keep the retirement record for the next
      // open to retry. The replacement must not inherit the old capabilities.
    } finally {
      if (stillCandidate()) this.scheduleIdleCheck(key, runtime);
    }
  }
}
