import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { changeHostGrant, readHostGrants } from "../../sandbox/host-grants.js";
import { InteractionBridge } from "./interaction-bridge.js";
import { hostAccessTools } from "./host-access-tools.js";

it
  .skipIf(!["linux", "darwin"].includes(process.platform))
  .each(["settings change", "workspace replacement"])(
  "accepts the user's lower access mode and fences a pending approval after a %s",
  async (intervention) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "host-tool-"));
    const cwd = join(root, "project");
    const data = join(root, "data");
    const other = join(root, "other");
    const events: Array<Record<string, unknown>> = [];
    const bridge = new InteractionBridge((event) => events.push(event));
    try {
      await Promise.all([mkdir(cwd), mkdir(data), mkdir(other)]);
      vi.stubEnv("PI_SCIENCE_HOME", join(root, "service"));
      vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
      const tool = hostAccessTools(cwd, bridge).find(({ name }) => name === "request_host_access")!;
      const run = (path: string) =>
        tool.execute(
          "request",
          { host_path: path, mode: "rw" },
          () => {},
          {} as Parameters<typeof tool.execute>[3],
          {} as Parameters<typeof tool.execute>[4],
          {} as Parameters<typeof tool.execute>[5],
        );
      const first = run(data);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect((await readHostGrants(cwd)).grants).toEqual([]);
      bridge.notify("extension_ui_response", { id: events[0]!.id, value: "ro" });
      expect(await first).toMatchObject({ details: { status: "granted", mode: "ro", path: data } });
      const approvalCwd = intervention === "workspace replacement" ? join(root, "empty") : cwd;
      if (approvalCwd !== cwd) await mkdir(approvalCwd);
      const requester = hostAccessTools(approvalCwd, bridge).find(
        ({ name }) => name === "request_host_access",
      )!;
      const pending = requester.execute(
        "stale-request",
        { host_path: other, mode: "rw" },
        () => {},
        {} as Parameters<typeof tool.execute>[3],
        {} as Parameters<typeof tool.execute>[4],
        {} as Parameters<typeof tool.execute>[5],
      );
      const stale = expect(pending).rejects.toThrow("Folder access changed");
      await vi.waitFor(() => expect(events).toHaveLength(2));
      if (intervention === "workspace replacement") {
        await rename(approvalCwd, join(root, "original"));
        await mkdir(approvalCwd);
        expect((await readHostGrants(approvalCwd)).revision).toBe(0);
      } else {
        await changeHostGrant(cwd, data, null, await readHostGrants(cwd));
      }
      bridge.notify("extension_ui_response", { id: events[1]!.id, value: "rw" });
      await stale;
      expect((await readHostGrants(approvalCwd)).grants).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(!["linux", "darwin"].includes(process.platform))(
  "reports a replaced covering directory and prompts to renew its exact grant",
  async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "host-tool-renew-"));
    const cwd = join(root, "project");
    const data = join(root, "data");
    const nested = join(data, "nested");
    const events: Array<Record<string, unknown>> = [];
    const bridge = new InteractionBridge((event) => events.push(event));
    try {
      await Promise.all([mkdir(cwd), mkdir(nested, { recursive: true })]);
      vi.stubEnv("PI_SCIENCE_HOME", join(root, "service"));
      vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      await changeHostGrant(cwd, data, "ro", await readHostGrants(cwd));
      const before = (await readHostGrants(cwd)).grants[0]!;
      const tool = hostAccessTools(cwd, bridge).find(({ name }) => name === "request_host_access")!;
      const run = (path: string) =>
        tool.execute(
          "renew",
          { host_path: path, mode: "ro" },
          () => {},
          {} as Parameters<typeof tool.execute>[3],
          {} as Parameters<typeof tool.execute>[4],
          {} as Parameters<typeof tool.execute>[5],
        );
      expect(await run(nested)).toMatchObject({ details: { status: "already_allowed" } });
      await rename(data, join(root, "old-data"));
      await mkdir(nested, { recursive: true });
      expect(await run(nested)).toMatchObject({
        details: { status: "stale_grant", grantPath: data },
      });
      expect(events).toHaveLength(0);

      const renewed = run(data);
      await vi.waitFor(() => expect(events).toHaveLength(1));
      bridge.notify("extension_ui_response", { id: events[0]!.id, value: "ro" });
      expect(await renewed).toMatchObject({ details: { status: "granted", path: data } });
      expect((await readHostGrants(cwd)).grants[0]?.inode).not.toBe(before.inode);
      const { workspacePolicy } = await import("../../sandbox/policy.js");
      expect((await workspacePolicy(cwd)).readPaths).toContain(data);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(!["linux", "darwin"].includes(process.platform))(
  "rejects a replaced exact grant after waiting for the approval lease",
  async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "host-tool-queued-"));
    const cwd = join(root, "project");
    const data = join(root, "data");
    const events: Array<Record<string, unknown>> = [];
    const bridge = new InteractionBridge((event) => events.push(event));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enter!: () => void;
    const acquired = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocker = bridge.withPermission("unrelated-approval", async () => {
      enter();
      await held;
    });
    try {
      await Promise.all([mkdir(cwd), mkdir(data), acquired]);
      vi.stubEnv("PI_SCIENCE_HOME", join(root, "service"));
      vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
      const state = await readHostGrants(cwd);
      await changeHostGrant(cwd, data, "ro", state);
      const before = await readHostGrants(cwd);
      const withPermission = vi.spyOn(bridge, "withPermission");
      const tool = hostAccessTools(cwd, bridge).find(({ name }) => name === "request_host_access")!;
      const run = () =>
        tool.execute(
          "queued",
          { host_path: data, mode: "ro" },
          () => {},
          {} as Parameters<typeof tool.execute>[3],
          {} as Parameters<typeof tool.execute>[4],
          {} as Parameters<typeof tool.execute>[5],
        );

      const pending = run();
      await vi.waitFor(() => expect(withPermission).toHaveBeenCalledOnce());
      await rename(data, join(root, "old-data"));
      await mkdir(data);
      release();

      await expect(pending).rejects.toThrow("The folder changed while the request was queued");
      expect(events).toHaveLength(0);
      expect(await readHostGrants(cwd)).toEqual(before);

      const retry = run();
      await vi.waitFor(() => expect(events).toHaveLength(1));
      bridge.notify("extension_ui_response", { id: events[0]!.id, value: "ro" });
      expect(await retry).toMatchObject({ details: { status: "granted", path: data } });
      expect(await run()).toMatchObject({ details: { status: "already_allowed" } });
      expect(events).toHaveLength(1);
    } finally {
      release();
      await blocker;
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
