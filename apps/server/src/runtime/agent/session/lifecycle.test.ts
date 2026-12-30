import { expect, it, vi } from "vitest";
import { identity } from "./identity.js";
import { reloadConfiguration } from "./lifecycle.js";
import type { Live } from "./types.js";

it("reloads only the affected workspace and defers retirement of its busy worker", async () => {
  const cwd = "/workspace/project";
  const otherCwd = "/workspace/project-other";
  const worker = (workspace: string, key: string, busy: boolean) =>
    ({
      key,
      busy,
      restartPending: false,
      runtime: {
        cwd: workspace,
        sessionId: key,
        hasPendingExecutionNotifications: false,
        sendCommand: vi.fn(async () => ({ success: true, data: { busy } })),
      },
    }) as unknown as Live;
  const idle = worker(cwd, "idle", false);
  const active = worker(cwd, "active", true);
  const other = worker(otherCwd, "other", false);
  const live = new Map([
    [identity(cwd, idle.key), idle],
    [identity(cwd, active.key), active],
    [identity(otherCwd, other.key), other],
  ]);
  const opening = new Map([[identity(otherCwd, "opening"), new Promise<never>(() => {})]]);
  const stopForReload = vi.fn(async (_item: Live, _handoff?: boolean) => {});

  await reloadConfiguration(
    {
      live,
      opening,
      stopForReload,
      notificationHandoffs: new Map(),
      stopping: false,
      manager: { hasActiveTasks: (runtime: Live["runtime"]) => runtime === active.runtime },
      open: vi.fn(),
      withMutation: async (_cwd, _sessionId, operation) => operation(),
    },
    cwd,
  );

  expect(stopForReload).toHaveBeenCalledExactlyOnceWith(idle, false);
  expect(active.restartPending).toBe(true);
  expect(other.restartPending).toBe(false);
});
