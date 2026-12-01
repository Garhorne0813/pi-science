import { modelResourceStateSchema } from "@pi-science/contracts";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelConfigMigration } from "./migration/model-config-migration.js";
import { ModelConfigService } from "./model-config-service.js";
import { readLegacyState, updateLegacyState } from "./migration/legacy-fixture.js";
import { buildApp } from "../app/app.js";
import { createServerModules } from "../app/server-modules.js";
import { loadConfig } from "../config/config.js";
import { AgentRuntimeManager } from "../runtime/agent/agent-runtime-manager.js";
import { DirectTitleGenerator } from "../runtime/title/ai-title-service.js";
import { openCoreRunner } from "../runtime/agent/core-runner-runtime.js";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-review-v2-"));
  vi.stubEnv("PI_SCIENCE_HOME", root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
async function sourceProvider(id: string, url: string, model = "test") {
  const endpointId = `ep-${id}`;
  await updateLegacyState((state) => {
    state.providers.push({
      id,
      name: id,
      kind: "user",
      adapter: "openai-compatible",
      auth_kind: "none",
      catalog_mode: "manual",
      enabled: true,
      source: "user",
    });
    state.endpoints.push({
      id: endpointId,
      name: id,
      base_url: url,
      protocol: "openai",
      credential_ref: null,
      enabled: true,
      health: "unknown",
      data_egress: "local",
    });
    state.bindings.push({
      id: `bind-${id}`,
      provider_id: id,
      endpoint_id: endpointId,
      enabled: true,
      priority: 100,
    });
    state.models.push({
      provider_id: id,
      model_id: model,
      display_name: `${id} · ${model}`,
      enabled: true,
      capabilities: {
        reasoning: false,
        thinking_levels: ["off"],
        context_window: 8192,
        max_output_tokens: 4096,
      },
      capability_source: "manual",
      verified_at: null,
      discovered_at: null,
    });
  });
}
async function bytes() {
  return Object.fromEntries(
    await Promise.all(
      (await readdir(root))
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => [name, await readFile(join(root, name), "utf8")]),
    ),
  );
}
it.each([
  ["query", "https://gateway.example/v1?profile=research", "test"],
  ["fragment", "https://gateway.example/v1#profile", "test"],
  ["userinfo", "https://user:password@gateway.example/v1", "test"],
  ["duplicate models", "http://127.0.0.1:9001/v1", "duplicate"],
])(
  "classifies incompatible native %s before committing a mixed import",
  async (_case, url, model) => {
    await sourceProvider("user-incompatible", url, "test");
    if (model === "duplicate")
      await updateLegacyState((state) => {
        state.models.push(structuredClone(state.models[0]!));
      });
    expect(modelResourceStateSchema.safeParse(readLegacyState()).success).toBe(true);
    await sourceProvider("user-healthy", "http://127.0.0.1:9000/v1");
    const service = new ModelConfigService(),
      migration = new ModelConfigMigration(service);
    const before = await bytes(),
      plan = await migration.plan();
    expect(plan.providers).toContainEqual(
      expect.objectContaining({
        provider_id: "user-incompatible",
        status: "blocked",
        reasons: ["native_schema_incompatible"],
      }),
    );
    expect(plan.snapshot.config.providers["user-incompatible"]).toBeUndefined();
    expect(plan.providers).toContainEqual(
      expect.objectContaining({ provider_id: "user-healthy", status: "migrated" }),
    );
    expect(await bytes()).toEqual(before);
    await expect(migration.apply(0, plan.source_revision)).rejects.toMatchObject({
      code: "import_blocked",
    });
    expect(await bytes()).toEqual(before);
    await migration.apply(0, plan.source_revision, ["user-incompatible"]);
    expect(Object.keys(service.readSync().config.providers)).toEqual(["user-healthy"]);
    for (const [name, content] of Object.entries(before))
      expect(await readFile(join(root, name), "utf8")).toBe(content);
  },
);
it(
  "uses imported native aliases for Settings, ordinary sessions and real research/review Workers without rewriting the saved default",
  async () => {
    const requests: Array<{ url?: string; model: string }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ url: request.url, model: body.model });
      response.writeHead(200, { "content-type": "text/event-stream" });
      const base = {
        id: "alias-test",
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
      };
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const cfg = {
      ...loadConfig({ PI_SCIENCE_REQUIRE_INTERNAL_TOKEN: "0", LOG_LEVEL: "silent" }),
      nodePiManager: false,
      nodeSessions: false,
      nodeSse: false,
      nodeFiles: false,
    };
    const modules = createServerModules(cfg, { sqliteEnabled: false }),
      app = buildApp(cfg, modules),
      manager = new AgentRuntimeManager();
    try {
      const cwd = join(root, "workspace");
      await mkdir(join(cwd, ".pi-science"), { recursive: true });
      await sourceProvider(
        "user-healthy",
        `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      );
      await updateLegacyState((state) => {
        state.aliases["old-healthy/test"] = "user-healthy/test";
      });
      await writeFile(
        join(root, "config.json"),
        JSON.stringify({ model: "old-healthy/test", thinking: "off" }),
      );
      const migration = new ModelConfigMigration(new ModelConfigService()),
        plan = await migration.plan();
      await migration.apply(0, plan.source_revision);
      const saved = await readFile(join(root, "config.json"), "utf8"),
        native = await readFile(join(root, "models.json"), "utf8");
      const settings = await app.inject({ method: "GET", url: "/api/settings/config" });
      expect(settings.statusCode).toBe(200);
      expect(settings.json()).toMatchObject({
        model: "user-healthy/test",
        unavailable_model: null,
      });
      expect(
        (await app.inject({ method: "GET", url: "/api/model-selection/default" })).json().selection,
      ).toEqual({ model: "user-healthy/test", thinking: "off" });
      const session = await modules.sessions.create({
        cwd,
        config: { skills: [], extensions: [] },
      });
      if (!("id" in session)) throw new Error(session.error);
      expect(await modules.sessions.state(session.id, cwd)).toMatchObject({
        model: "user-healthy/test",
      });
      for (const purpose of ["research", "review"] as const) {
        const runtime = await openCoreRunner(
          manager,
          { environment: async () => ({}) },
          cwd,
          "alias",
          "owner",
          purpose,
        );
        await runtime.initialize();
        expect(
          await runtime.prompt({
            message: "Respond ok",
            clientMessageId: purpose,
            deadline: Date.now() + 15000,
          }),
        ).toBe("ok");
      }
      expect(
        await new DirectTitleGenerator().generate("Generate a title", AbortSignal.timeout(15_000)),
      ).toBe("ok");
      expect(requests).toEqual([
        { url: "/v1/chat/completions", model: "test" },
        { url: "/v1/chat/completions", model: "test" },
        { url: "/v1/chat/completions", model: "test" },
      ]);
      expect(await readFile(join(root, "config.json"), "utf8")).toBe(saved);
      expect(await readFile(join(root, "models.json"), "utf8")).toBe(native);
    } finally {
      await manager.shutdownAll();
      await modules.sessions.shutdownAll();
      await app.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // This scenario cold-starts an ordinary session, research/review and title
    // Workers. Hosted Windows startup needs a budget for all four processes.
  },
  process.platform === "win32" ? 90_000 : 60_000,
);
it.each(["constructor", `user-${"a".repeat(201)}`])(
  "blocks legacy provider ID %s using the target schema rather than treating inherited names as existing",
  async (id) => {
    await sourceProvider("user-source", "http://127.0.0.1:9000/v1");
    await updateLegacyState((state) => {
      state.providers[0]!.id = id;
      state.models[0]!.provider_id = id;
      state.bindings[0]!.provider_id = id;
    });
    expect(readLegacyState().providers).toHaveLength(1);
    expect(modelResourceStateSchema.safeParse(readLegacyState()).success).toBe(true);
    const plan = await new ModelConfigMigration(new ModelConfigService()).plan();
    expect(plan.providers).toContainEqual(
      expect.objectContaining({
        provider_id: id,
        status: "blocked",
        reasons: ["native_schema_incompatible"],
      }),
    );
    expect(Object.hasOwn(plan.snapshot.config.providers, id)).toBe(false);
  },
);
