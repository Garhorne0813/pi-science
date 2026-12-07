import { AgentRuntimeManager } from "./agent-runtime-manager.js";
import { DurableTurnLifecycle } from "../artifacts/turn-lifecycle.js";
import { ExecutionRepository } from "../executions/execution-repository.js";
import { PromptRequestRepository } from "../node/prompt-request-repository.js";
import { PromptSubmissionService } from "../node/session-use-cases.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { SessionTitleRepository } from "../node/session-titles.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerNodeSessionRoutes } from "../../http/routes/node-session-routes.js";
import { workspaceFile } from "../../storage/persistence.js";
import { ConversationEventHub } from "../events/conversation-event-hub.js";
import { NodeSessionService } from "../node/node-session-service.js";
import { AgentSessionRepository } from "./agent-session-repository.js";
import { AgentCoreSessionService } from "./agent-core-session-service.js";
import { AgentRuntimeTimeoutError } from "./agent-runtime-errors.js";
import { AgentSessionRegistry } from "./agent-session-registry.js";

const roots: string[] = [];
const services: NodeSessionService[] = [];
const stores: SqliteStateStore[] = [];
const initialConfig = { model: "openai/gpt-4.1-mini", thinking: "low", skills: [], extensions: [] };

async function workspace() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-science-core-faults-")));
  roots.push(cwd);
  const home = join(cwd, "home");
  await mkdir(home);
  await mkdir(join(cwd, ".pi-science"));
  await writeFile(join(home, "config.json"), JSON.stringify(initialConfig));
  vi.stubEnv("PI_SCIENCE_HOME", home);
  vi.stubEnv("PI_SCIENCE_AGENT_RUNTIME", "agent-core");
  return cwd;
}

async function openStore(cwd: string) {
  const store = new SqliteStateStore({
    path: join(cwd, "home", "state.sqlite"),
    separateReader: true,
  });
  stores.push(store);
  await store.start();
  return store;
}

function service(store?: SqliteStateStore) {
  const events: Array<Record<string, unknown>> = [];
  const hub = new ConversationEventHub({
    append: async (_cwd, _id, event) => {
      events.push(JSON.parse(event.data) as Record<string, unknown>);
    },
    readAfter: async () => [],
  });
  const registry = new AgentSessionRegistry(store);
  const repository = new AgentSessionRepository(registry, store);
  const environment = { environment: async () => ({}) };
  const executions = new ExecutionRepository(store);
  const core = new AgentCoreSessionService(
    hub,
    environment,
    {},
    {
      manager: new AgentRuntimeManager(undefined, executions, undefined, registry, store),
      repository,
      turns: new DurableTurnLifecycle(hub, store),
      executions,
    },
  );
  const instance = new NodeSessionService(hub, repository, environment, undefined, {}, core);
  services.push(instance);
  return { instance, events, repository, registry };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(services.splice(0).map((instance) => instance.shutdownAll()));
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })),
  );
  vi.unstubAllEnvs();
});

describe("agent-core fault recovery", () => {
  it("does not admit the same prompt again after losing its acknowledgement and restarting", async () => {
    const cwd = await workspace();
    const store = await openStore(cwd);
    const { instance, events, repository } = service(store);
    const created = await instance.create({ cwd, config: initialConfig });
    if (!("id" in created)) throw new Error(String(created.error));
    const core = (instance as unknown as { agentCore: AgentCoreSessionService }).agentCore;
    const runtime = core.liveRuntime(cwd)!;
    const send = runtime.sendCommand.bind(runtime);
    let admissions = 0;
    vi.spyOn(runtime, "sendCommand").mockImplementation(async (type, params) => {
      const result = await send(type, params);
      if (type === "prompt") {
        admissions += 1;
        throw new AgentRuntimeTimeoutError("prompt", 30_000);
      }
      return result;
    });
    const app = Fastify();
    registerNodeSessionRoutes(
      app,
      instance,
      repository,
      undefined,
      new SessionTitleRepository(store),
      undefined,
      {
        promptSubmissions: new PromptSubmissionService(
          instance,
          repository,
          new PromptRequestRepository(repository, "before", store),
        ),
      },
    );
    const requestId = "8d3e4e4d-0b7c-4f0d-b6b6-8791b098a164";
    const url = `/api/sessions/${created.id}/prompts?cwd=${encodeURIComponent(cwd)}`;
    try {
      const first = await app.inject({
        method: "POST",
        url,
        payload: { message: "one durable prompt", client_message_id: requestId },
      });
      expect(first.statusCode).toBe(504);
      expect(first.json()).toMatchObject({ code: "timeout", status: "indeterminate" });
      const retry = await app.inject({
        method: "POST",
        url,
        payload: { message: "one durable prompt", client_message_id: requestId },
      });
      expect(retry.statusCode).toBe(202);
      expect(retry.json()).toMatchObject({ status: "persisted" });
      expect(admissions).toBe(1);
      await vi.waitFor(
        () => expect(events.some((event) => event.type === "operation.settled")).toBe(true),
        { timeout: 5_000 },
      );
      await instance.shutdownAll();
    } finally {
      await app.close();
    }

    await store.close();
    const reopened = await openStore(cwd);
    const { instance: restarted, repository: history } = service(reopened);
    const secondApp = Fastify();
    registerNodeSessionRoutes(
      secondApp,
      restarted,
      history,
      undefined,
      new SessionTitleRepository(reopened),
      undefined,
      {
        promptSubmissions: new PromptSubmissionService(
          restarted,
          history,
          new PromptRequestRepository(history, "after", reopened),
        ),
      },
    );
    try {
      const retry = await secondApp.inject({
        method: "POST",
        url,
        payload: { message: "one durable prompt", client_message_id: requestId },
      });
      expect(retry.json()).toMatchObject({ status: "persisted" });
      expect(restarted.processCount).toBe(0); // Durable reconciliation needs no new admission.
      expect(
        (await history.messages(cwd, created.id)).filter(
          (message) => message.client_message_id === requestId,
        ),
      ).toHaveLength(1);
    } finally {
      await secondApp.close();
    }
  }, 20_000);

  it("uses durable configuration after concurrent changes and ignores stale sidecar model values", async () => {
    const cwd = await workspace();
    const store = await openStore(cwd);
    const first = service(store).instance;
    const created = await first.create({ cwd, config: initialConfig });
    if (!("id" in created)) throw new Error(String(created.error));
    const committed: Array<{ model: unknown; thinking: unknown }> = [];
    const requests = [
      first.configure(created.id, cwd, "openai/gpt-5", "medium"),
      first.configure(created.id, cwd, "openai/not-a-real-model", "high"),
      first.configure(created.id, cwd, "openai/gpt-5-mini", "high"),
    ];
    const results = await Promise.all(
      requests.map((request) =>
        request.then((result) => {
          if (result.success) committed.push({ model: result.model, thinking: result.thinking });
          return result;
        }),
      ),
    );
    expect(results).toMatchObject([
      { success: true },
      { success: false, code: "invalid_model" },
      { success: true },
    ]);
    const last = committed.at(-1)!;
    const path = workspaceFile(
      cwd,
      `agent-session-config/${createHash("sha256").update(created.id).digest("hex")}.json`,
    );
    await writeFile(
      path,
      JSON.stringify({ model: "openai/not-a-real-model", thinking: "off", skills: [] }),
    );
    await first.shutdownAll();
    await store.close();
    const reopened = await openStore(cwd);
    const second = service(reopened).instance;
    expect(await second.state(created.id, cwd)).toMatchObject(last);
    expect(second.processCount).toBe(0);
    expect(await second.resume(created.id, cwd)).toMatchObject({ success: true });
    expect(await second.state(created.id, cwd)).toMatchObject(last);
  }, 20_000);

  it("keeps current sessions deleted after list, restart, reopen, and another delete", async () => {
    const cwd = await workspace();
    const store = await openStore(cwd);
    const { instance: first, registry, repository } = service(store);
    const created = await first.create({ cwd, config: initialConfig });
    if (!("id" in created)) throw new Error(String(created.error));
    const { id } = created;
    expect(await registry.get(cwd, id)).toMatchObject({
      backend: "agent-core",
      state: "active",
    });
    expect(await first.delete(id, cwd)).toMatchObject({ success: true });
    expect((await repository.list(cwd)).map((row) => row.id)).not.toContain(id);
    expect(await repository.findSession(cwd, id)).toBeNull();
    expect(await repository.messages(cwd, id)).toEqual([]);
    expect(await repository.messagesPage(cwd, id)).toMatchObject({ messages: [] });
    await first.shutdownAll();
    await store.close();
    const reopened = await openStore(cwd);
    const { instance: second, repository: after, registry: afterRegistry } = service(reopened);
    expect(await second.resume(id, cwd)).toMatchObject({ success: false, code: "not_found" });
    expect(await second.delete(id, cwd)).toMatchObject({ success: true });
    expect((await after.list(cwd)).map((row) => row.id)).not.toContain(id);
    expect(await afterRegistry.get(cwd, id)).toMatchObject({ state: "deleted" });
  }, 20_000);

  it("persists deletion before failed file cleanup and lets a restarted service finish cleanup", async () => {
    const cwd = await workspace();
    const first = service().instance;
    const created = await first.create({ cwd, config: initialConfig });
    if (!("id" in created)) throw new Error(String(created.error));
    const { id } = created;
    await first.shutdownAll();
    const repository = new AgentSessionRepository();
    const path = (await repository.findPath(cwd, id))!;
    const markDeleted = AgentSessionRegistry.prototype.markDeleted;
    const breakCleanup = vi
      .spyOn(AgentSessionRegistry.prototype, "markDeleted")
      .mockImplementation(async function (this: AgentSessionRegistry, workspace, session, target) {
        await markDeleted.call(this, workspace, session, target);
        await rm(target);
        await mkdir(target); // The accepted path becomes impossible to unlink after the tombstone.
      });
    try {
      expect(await first.delete(id, cwd)).toMatchObject({ success: false, code: "delete_failed" });
    } finally {
      breakCleanup.mockRestore();
    }
    expect((await stat(path)).isDirectory()).toBe(true);
    expect((await new AgentSessionRepository().list(cwd)).map((row) => row.id)).not.toContain(id);
    expect(await new AgentSessionRepository().findPath(cwd, id)).toBeNull();
    const second = service().instance;
    expect(await second.resume(id, cwd)).toMatchObject({ success: false, code: "not_found" });
    await rm(path, { recursive: true });
    expect(await second.delete(id, cwd)).toMatchObject({ success: true });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await new AgentSessionRepository().list(cwd)).map((row) => row.id)).not.toContain(id);
  }, 20_000);
});
