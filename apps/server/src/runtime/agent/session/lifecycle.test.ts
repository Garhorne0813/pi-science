import { expect, it, vi } from "vitest";
import { identity } from "./identity.js";
import { reloadConfiguration } from "./lifecycle.js";
import type { Live } from "./types.js";

it("reloads only the affected workspace and defers retirement of its busy worker", async () => {
  const cwd = "/workspace/project";
  const otherCwd = "/workspace/project-other";
  const idle = { key: "idle", busy: false, restartPending: false } as Live;
  const active = { key: "active", busy: true, restartPending: false } as Live;
  const other = { key: "other", busy: false, restartPending: false } as Live;
  const live = new Map([
    [identity(cwd, idle.key), idle],
    [identity(cwd, active.key), active],
    [identity(otherCwd, other.key), other],
  ]);
  const opening = new Map([[identity(otherCwd, "opening"), new Promise<never>(() => {})]]);
  const stopForReload = vi.fn(async (_item: Live) => {});

  await reloadConfiguration({ live, opening, stopForReload }, cwd);

  expect(stopForReload).toHaveBeenCalledExactlyOnceWith(idle);
  expect(active.restartPending).toBe(true);
  expect(other.restartPending).toBe(false);
});
