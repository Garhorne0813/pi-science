import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireWorkspace } from "../workspace-context.js";
import {
  changeHostGrant,
  hostGrantMode,
  hostGrantPathInput,
  hostGrantVersion,
  readHostGrants,
} from "../../runtime/sandbox/host-grants.js";
import { configuredHostGrants } from "../../runtime/sandbox/profiles.js";
import { requireSandboxPlatform } from "../../runtime/sandbox/platform.js";

const workspaceInput = z.object({ cwd: z.string().min(1) });
const mutationInput = workspaceInput
  .extend({
    path: hostGrantPathInput,
    mode: hostGrantMode.nullable(),
    ...hostGrantVersion.shape,
  })
  .strict();

export function registerHostGrantRoutes(app: FastifyInstance) {
  app.get("/api/settings/host-grants", async (request) => {
    requireSandboxPlatform();
    const cwd = await requireWorkspace(workspaceInput.parse(request.query).cwd);
    const [state, configured] = await Promise.all([readHostGrants(cwd), configuredHostGrants(cwd)]);
    return {
      workspaceKey: state.workspaceKey,
      revision: state.revision,
      grants: state.grants.map(({ path, mode }) => ({ path, mode })),
      configured,
    };
  });
  app.put("/api/settings/host-grants", async (request, reply) => {
    try {
      requireSandboxPlatform();
      const { cwd, path, mode, workspaceKey, revision } = mutationInput.parse(request.body);
      return {
        revision: await changeHostGrant(await requireWorkspace(cwd), path, mode, {
          workspaceKey,
          revision,
        }),
      };
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : "Could not change folder access" });
    }
  });
}
