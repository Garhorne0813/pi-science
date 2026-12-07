import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeManager,
  hasActiveWorkspaceRuntimes,
  closeIdleWorkspaceRuntimes,
} from "./agent-runtime-manager.js";
import { AgentRuntimeCapacityError } from "./agent-runtime-errors.js";

const roots: string[] = [];
const managers: AgentRuntimeManager[] = [];

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.shutdownAll()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

describe("AgentRuntimeManager", () => {
  it("keeps the workspace occupied until exit cleanup drains exactly once", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-exit-drain-"));
    roots.push(cwd);
    await mkdir(join(cwd, ".pi-science"));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleanup = vi.fn(async () => gate);
    const manager = new AgentRuntimeManager(cleanup);
    managers.push(manager);
    const runtime = await manager.start("draining", {
      cwd,
      sessionsRoot: join(cwd, ".pi-science/agent-sessions"),
      model: { provider: "openai", modelId: "gpt-4.1-mini" },
    });
    const stopping = manager.stop("draining");
    try {
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
      expect(runtime.isClosed).toBe(true);
      expect(await hasActiveWorkspaceRuntimes(cwd)).toBe(true);
      await expect(closeIdleWorkspaceRuntimes(cwd)).rejects.toThrow();
    } finally {
      release();
      await stopping;
    }
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(await hasActiveWorkspaceRuntimes(cwd)).toBe(false);
  }, 20_000);

  it("keeps workers with active operations, queued messages, pending interactions, or active tasks", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-idle-guards-"));
    roots.push(cwd);
    const sessionsRoot = join(cwd, ".pi-science", "agent-sessions");
    await mkdir(sessionsRoot, { recursive: true });
    vi.stubEnv("PI_SCIENCE_IDLE_RUNTIME_MS", "100");
    const manager = new AgentRuntimeManager();
    managers.push(manager);
    const runtime = await manager.start("guarded", {
      cwd,
      sessionsRoot,
      model: { provider: "openai", modelId: "gpt-4.1-mini" },
    });
    const idle = await runtime.sendCommand("get_state");
    expect(idle.success).toBe(true);
    const probe = vi.spyOn(runtime, "sendCommand");
    const activeTasks = vi.spyOn(manager, "hasActiveTasks").mockReturnValue(false);
    try {
      for (const [protectedState, hasActiveTasks] of [
        [{ busy: true }, false],
        [{ queues: [{}] }, false],
        [{ pendingInteraction: true }, false],
        [{}, true],
      ] as const) {
        activeTasks.mockReturnValue(hasActiveTasks);
        probe.mockClear().mockResolvedValue({
          success: true,
          data: { ...idle.data, ...protectedState },
        });
        // A second probe proves the first check completed without eviction.
        await vi.waitFor(() => expect(probe.mock.calls.length).toBeGreaterThanOrEqual(2));
        expect(runtime.isClosed).toBe(false);
      }
    } finally {
      probe.mockRestore();
      activeTasks.mockRestore();
    }
    await vi.waitFor(() => expect(runtime.isClosed).toBe(true), { timeout: 5_000 });
  }, 20_000);

  it("shares capacity and excludes duplicate owners across managers", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-agent-capacity-"));
    roots.push(cwd);
    await mkdir(join(cwd, ".pi-science"));
    const first = new AgentRuntimeManager(),
      second = new AgentRuntimeManager();
    managers.push(first, second);
    const options = {
      cwd,
      sessionsRoot: join(cwd, ".pi-science", "agent-sessions"),
      model: { provider: "openai", modelId: "gpt-4.1-mini" },
    };
    vi.stubEnv("PI_SCIENCE_AGENT_MAX_WORKERS", "1");
    const runtime = await first.start("first", options);
    // Typed, so the caller can record a definite rejection instead of an
    // ambiguous one and let the same prompt ID retry.
    await expect(second.start("extra", options)).rejects.toThrow(AgentRuntimeCapacityError);
    vi.stubEnv("PI_SCIENCE_AGENT_MAX_WORKERS", "2");
    await expect(
      second.start("duplicate", { ...options, sessionId: runtime.sessionId }),
    ).rejects.toThrow("another manager");
    await first.stop("first");
    const reopened = await second.start("reopened", { ...options, sessionId: runtime.sessionId });
    expect(reopened.sessionId).toBe(runtime.sessionId);
  }, 20000);
  it("checks and drains workspace workers across managers without stopping another workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-runtime-lifecycle-"));
    const other = await mkdtemp(join(tmpdir(), "pi-science-runtime-other-"));
    roots.push(cwd, other);
    await mkdir(join(cwd, ".pi-science"));
    await mkdir(join(other, ".pi-science"));
    const first = new AgentRuntimeManager(),
      second = new AgentRuntimeManager();
    managers.push(first, second);
    const options = {
      cwd,
      sessionsRoot: join(cwd, ".pi-science/agent-sessions"),
      model: { provider: "openai", modelId: "gpt-4.1-mini" },
    };
    const runtime = await first.start("hidden", options);
    await second.start("unrelated", {
      ...options,
      cwd: other,
      sessionsRoot: join(other, ".pi-science/agent-sessions"),
    });
    const snapshot = vi
      .spyOn(runtime, "sendCommand")
      .mockResolvedValue({ success: true, data: { busy: true } });
    expect(await hasActiveWorkspaceRuntimes(cwd)).toBe(true);
    snapshot.mockRestore();
    expect(await hasActiveWorkspaceRuntimes(cwd)).toBe(false);
    await closeIdleWorkspaceRuntimes(cwd);
    expect(first.processCount).toBe(0);
    expect(second.processCount).toBe(1);
  }, 20000);

  it("deduplicates opens of the same session and clears ownership on exit", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-agent-manager-"));
    roots.push(cwd);
    const sessionsRoot = join(cwd, ".pi-science", "agent-sessions");
    await mkdir(sessionsRoot, { recursive: true });
    const manager = new AgentRuntimeManager();
    managers.push(manager);
    const options = { cwd, sessionsRoot, model: { provider: "openai", modelId: "gpt-4.1-mini" } };
    const first = await manager.start("create", options);
    const duplicate = await manager.start("same-session", {
      ...options,
      sessionId: first.sessionId,
    });
    expect(duplicate).toBe(first);
    expect(manager.processCount).toBe(1);
    await manager.stop("create");
    expect(manager.processCount).toBe(0);
  });
});

it("retains failed exit cleanup and retries it before allowing the same session to restart", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-science-revoke-retry-"));
  roots.push(cwd);
  const sessionsRoot = join(cwd, ".pi-science/agent-sessions");
  await mkdir(sessionsRoot, { recursive: true });
  const cleanup = vi
    .fn()
    .mockRejectedValueOnce(new Error("kernel revocation failed"))
    .mockResolvedValue(undefined);
  const manager = new AgentRuntimeManager(cleanup);
  managers.push(manager);
  const options = { cwd, sessionsRoot, model: { provider: "openai", modelId: "gpt-4.1-mini" } };
  const runtime = await manager.start("retry", options);
  await expect(manager.stop("retry")).rejects.toThrow("kernel revocation failed");
  await expect(
    manager.start("reopen", { ...options, sessionId: runtime.sessionId }),
  ).rejects.toThrow("revocation");
  await manager.stop("retry");
  expect(cleanup).toHaveBeenCalledTimes(2);
  const reopened = await manager.start("reopen", { ...options, sessionId: runtime.sessionId });
  expect(reopened.sessionId).toBe(runtime.sessionId);
});
