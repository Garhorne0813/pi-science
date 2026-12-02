import Fastify from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { registerModelRoutes } from "./model-config-routes.js";
import { CredentialStore } from "../../credentials/credential-store.js";
import type { NodeSessionService } from "../../runtime/node/node-session-service.js";
import { SettingsStore } from "../../storage/settings-store.js";
let root: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});
it("keeps MCP credentials inaccessible and immutable through retired model APIs", async () => {
  root = await mkdtemp(join(tmpdir(), "pi-retired-http-"));
  vi.stubEnv("PI_SCIENCE_HOME", root);
  const credentials = new CredentialStore();
  const key = await credentials.put({
    kind: "api_key",
    backend: "managed",
    secret: "mcp-secret",
    owner_kind: "mcp",
    owner_id: "connector-1",
  });
  const app = Fastify();
  registerModelRoutes(
    app,
    { reloadConfiguration: async () => [] } as unknown as NodeSessionService,
    new SettingsStore(),
  );
  try {
    for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
      const response = await app.inject({ method, url: `/api/credentials/${key.id}` });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain("mcp-secret");
    }
    expect((await credentials.getForRuntime(key.id))?.secret).toBe("mcp-secret");
  } finally {
    await app.close();
  }
});
