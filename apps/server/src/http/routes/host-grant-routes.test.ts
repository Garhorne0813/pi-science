import Fastify from "fastify";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { registerHostGrantRoutes } from "./host-grant-routes.js";
import { workspacePolicy } from "../../runtime/sandbox/policy.js";

it.skipIf(!["linux", "darwin"].includes(process.platform))(
  "saves, downgrades and revokes only the requested workspace grant",
  async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "host-routes-"));
    const cwd = join(root, "workspace");
    const other = join(root, "other");
    const path = join(root, "data");
    const app = Fastify();
    try {
      await Promise.all([
        mkdir(join(cwd, ".pi-science"), { recursive: true }),
        mkdir(other),
        mkdir(path),
      ]);
      vi.stubEnv("PI_SCIENCE_HOME", join(root, "service"));
      vi.stubEnv("PI_SCIENCE_SANDBOX_PROFILES", "");
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      registerHostGrantRoutes(app);
      const url = "/api/settings/host-grants";
      const snapshot = async () =>
        (await app.inject({ method: "GET", url, query: { cwd } })).json();
      const { workspaceKey } = await snapshot();
      const put = (mode: "ro" | "rw" | null, revision: number, target = path) =>
        app.inject({
          method: "PUT",
          url,
          payload: { cwd, path: target, mode, workspaceKey, revision },
        });
      expect((await put("rw", 0, "/")).statusCode).toBe(400);
      const alias = join(root, "alias");
      await symlink(path, alias);
      expect((await put("rw", 0, alias)).statusCode).toBe(400);
      expect((await put("rw", 0, join(root, "service"))).statusCode).toBe(400);
      expect((await put("rw", 0)).json()).toEqual({ revision: 1 });
      expect((await workspacePolicy(cwd)).writePaths).toContain(path);
      expect((await workspacePolicy(other)).readPaths).not.toContain(path);
      expect((await put("ro", 0)).statusCode).toBe(400);
      expect((await put("ro", 1)).json()).toEqual({ revision: 2 });
      const readOnly = await workspacePolicy(cwd);
      expect(readOnly.readPaths).toContain(path);
      expect(readOnly.writePaths).not.toContain(path);
      expect((await put(null, 2)).json()).toEqual({ revision: 3 });
      expect(await snapshot()).toEqual({
        workspaceKey,
        revision: 3,
        grants: [],
        configured: [],
      });
      expect((await workspacePolicy(cwd)).readPaths).not.toContain(path);
      await rename(cwd, join(root, "original"));
      await mkdir(join(cwd, ".pi-science"), { recursive: true });
      expect(await snapshot()).toMatchObject({
        workspaceKey: expect.not.stringMatching(workspaceKey),
        revision: 0,
      });
      expect((await put("rw", 0)).statusCode).toBe(400);
      expect((await workspacePolicy(cwd)).readPaths).not.toContain(path);
    } finally {
      await app.close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
