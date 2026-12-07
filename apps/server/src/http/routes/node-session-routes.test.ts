import { DurableEventStore } from "../../runtime/events/event-store.js";
import { SqliteAdmissionError } from "../../storage/sqlite/errors.js";
import { defaultErrorHandler } from "../error-handler.js";
import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import { createHash } from "node:crypto";
import { PromptRequestRepository } from "../../runtime/node/prompt-request-repository.js";
import { PromptSubmissionService } from "../../runtime/node/session-use-cases.js";
import { sessionFixturePath, writeSessionFixture } from "../../support/session-test-fixture.js";
import Fastify from "fastify";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceFile } from "../../storage/persistence.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerNodeSessionRoutes as registerNodeRoutesWithTitles } from "./node-session-routes.js";
import { NodeSessionService } from "../../runtime/node/node-session-service.js";
import { registerSessionReadRoutes as registerReadRoutesWithTitles } from "./session-routes.js";
import { AgentSessionRepository } from "../../runtime/agent/agent-session-repository.js";
import { SessionTitleRepository } from "../../runtime/node/session-titles.js";
import { AgentCoreSessionService } from "../../runtime/agent/agent-core-session-service.js";
import { AgentRuntimeManager } from "../../runtime/agent/agent-runtime-manager.js";
import { ConversationEventHub } from "../../runtime/events/conversation-event-hub.js";
import { DurableTurnLifecycle } from "../../runtime/artifacts/turn-lifecycle.js";
import { AgentSessionRegistry } from "../../runtime/agent/agent-session-registry.js";
import { AI_TITLE_PROMPT_INSTRUCTION } from "../../runtime/title/title-prompt.js";

const cleanup: string[] = [];
let nodeSessionService: NodeSessionService;
let sessionRepository: AgentSessionRepository;
let registry: AgentSessionRegistry;
const environmentFixture = {
  async environment(_cwd: string, inherited: NodeJS.ProcessEnv = process.env) {
    return { ...inherited };
  },
};
const original = { home: process.env.PI_SCIENCE_HOME };

let titleStore: InMemorySqliteStateStore;
let titleRepository: SessionTitleRepository;

function registerNodeSessionRoutes(
  app: Parameters<typeof registerNodeRoutesWithTitles>[0],
  sessions: Parameters<typeof registerNodeRoutesWithTitles>[1],
  repository: Parameters<typeof registerNodeRoutesWithTitles>[2],
  ai?: Parameters<typeof registerNodeRoutesWithTitles>[3],
  titles = titleRepository,
  approvals?: Parameters<typeof registerNodeRoutesWithTitles>[5],
  useCases?: Parameters<typeof registerNodeRoutesWithTitles>[6],
): void {
  registerNodeRoutesWithTitles(app, sessions, repository, ai, titles, approvals, {
    ...useCases,
    promptSubmissions:
      useCases?.promptSubmissions ??
      new PromptSubmissionService(
        sessions,
        repository,
        new PromptRequestRepository(repository, undefined, titleStore),
      ),
  });
}

function registerSessionReadRoutes(
  app: Parameters<typeof registerReadRoutesWithTitles>[0],
  repository: Parameters<typeof registerReadRoutesWithTitles>[1],
  sessions: Parameters<typeof registerReadRoutesWithTitles>[2],
): void {
  registerReadRoutesWithTitles(app, repository, sessions, titleRepository);
}

function makeSessionService(environment: typeof environmentFixture): NodeSessionService {
  const events = new ConversationEventHub(new DurableEventStore({}, titleStore));
  const agentCore = new AgentCoreSessionService(
    events,
    environment,
    {},
    {
      manager: new AgentRuntimeManager(undefined, undefined, undefined, registry),
      repository: sessionRepository,
      turns: new DurableTurnLifecycle(events, titleStore),
    },
  );
  return new NodeSessionService(events, sessionRepository, environment, undefined, {}, agentCore);
}

beforeEach(async () => {
  titleStore = new InMemorySqliteStateStore();
  await titleStore.start();
  titleRepository = new SessionTitleRepository(titleStore);
  registry = new AgentSessionRegistry(titleStore);
  sessionRepository = new AgentSessionRepository(registry);
  nodeSessionService = makeSessionService(environmentFixture);
  const root = join(
    tmpdir(),
    `pi-science-node-routes-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  cleanup.push(root);
  await mkdir(root, { recursive: true });
  process.env.PI_SCIENCE_HOME = join(root, "data");
  await mkdir(process.env.PI_SCIENCE_HOME!, { recursive: true });
  await writeFile(
    join(process.env.PI_SCIENCE_HOME!, "config.json"),
    JSON.stringify({ model: "openai/gpt-4.1-mini", thinking: "off" }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await nodeSessionService.shutdownAll();
  await titleStore.close();
  for (const [key, value] of Object.entries(original)) {
    const environmentKey = key === "home" ? "PI_SCIENCE_HOME" : key;
    if (value === undefined) delete process.env[environmentKey];
    else process.env[environmentKey] = value;
  }
  await Promise.all(
    cleanup
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

async function workspaceWithSessions(...ids: string[]): Promise<string> {
  const cwd = join(
    tmpdir(),
    `pi-science-route-workspace-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  cleanup.push(cwd);
  await mkdir(join(cwd, ".pi-science"), { recursive: true });
  const canonical = await realpath(cwd);
  for (const id of ids)
    await writeSessionFixture(canonical, id, [
      {
        id: `${id}-user`,
        message: { role: "user", content: [{ type: "text", text: `<hello ${id}>` }] },
      },
      {
        id: `${id}-assistant`,
        message: { role: "assistant", content: [{ type: "text", text: `answer ${id}` }] },
      },
    ]);
  return canonical;
}

function app() {
  const server = Fastify({ logger: false });
  registerSessionReadRoutes(server, sessionRepository, nodeSessionService);
  registerNodeSessionRoutes(server, nodeSessionService, sessionRepository);
  return server;
}

it("validates, persists and isolates session approval modes", async () => {
  const cwd = await workspaceWithSessions("mode-a", "mode-b");
  const server = Fastify();
  registerNodeSessionRoutes(server, nodeSessionService, sessionRepository);
  const url = `/api/sessions/mode-a/approval-mode?${new URLSearchParams({ cwd })}`;
  try {
    expect((await server.inject({ method: "GET", url })).json()).toEqual({
      mode: "ask",
      revision: 0,
    });
    expect(
      (await server.inject({ method: "PUT", url, payload: { mode: "full", revision: 0 } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await server.inject({ method: "PUT", url, payload: { mode: "unsafe", revision: 0 } }))
        .statusCode,
    ).toBe(400);
    const set = await server.inject({ method: "PUT", url, payload: { mode: "auto", revision: 0 } });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toEqual({
      mode: "auto",
      revision: 1,
      runtimeRestarted: false,
      kernelRestartCount: 0,
    });
    expect(
      (await server.inject({ method: "PUT", url, payload: { mode: "ask", revision: 0 } }))
        .statusCode,
    ).toBe(409);
    expect(
      (await server.inject({ method: "GET", url: url.replace("mode-a", "mode-b") })).json(),
    ).toEqual({ mode: "ask", revision: 0 });
    expect((await server.inject({ method: "GET", url })).json()).toEqual({
      mode: "auto",
      revision: 1,
    });
    const full = await server.inject({
      method: "PUT",
      url,
      payload: { mode: "full", revision: 1, acknowledgeFullAccess: true },
    });
    expect(full.json()).toEqual({
      mode: "full",
      revision: 2,
      runtimeRestarted: false,
      kernelRestartCount: 0,
    });
    const ask = await server.inject({ method: "PUT", url, payload: { mode: "ask", revision: 2 } });
    expect(ask.statusCode).toBe(200);
    expect(ask.json()).toEqual({
      mode: "ask",
      revision: 3,
      runtimeRestarted: false,
      kernelRestartCount: 0,
    });
    expect((await server.inject({ method: "GET", url })).json()).toEqual({
      mode: "ask",
      revision: 3,
    });
  } finally {
    await server.close();
  }
});

describe("native Node conversation routes", () => {
  it("serves cold-session commands without starting a worker", async () => {
    const cwd = await workspaceWithSessions("catalogue-session");
    const environment = vi
      .fn()
      .mockRejectedValue(new Error("A metadata request must not start a worker"));
    const service = makeSessionService({ environment });
    const beforeStart = vi.fn();
    service.configureBeforeRuntimeStart(beforeStart);
    const server = Fastify();
    registerNodeSessionRoutes(server, service, sessionRepository);
    const url = `/api/sessions/catalogue-session/commands?${new URLSearchParams({ cwd })}`;
    try {
      for (let request = 0; request < 2; request++) {
        const response = await server.inject({ method: "GET", url });
        expect(response.statusCode).toBe(200);
        expect(response.json().commands).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "skill:literature-review", source: "skill" }),
          ]),
        );
      }
      expect(await sessionRepository.messages(cwd, "catalogue-session")).toHaveLength(2);
      const missing = await server.inject({
        method: "GET",
        url: url.replace("catalogue-session", "missing-session"),
      });
      expect(missing.json()).toEqual({ commands: [] });
      const invalid = await server.inject({
        method: "GET",
        url: `/api/sessions/catalogue-session/commands?${new URLSearchParams({ cwd: join(cwd, "missing-directory") })}`,
      });
      expect(invalid.statusCode).not.toBe(200);
      expect(environment).not.toHaveBeenCalled();
      expect(beforeStart).not.toHaveBeenCalled();
      expect(await service.liveSessions(cwd)).toEqual([]);
      expect(await service.command("catalogue-session", cwd, "get_state")).toMatchObject({
        success: false,
        code: "runtime_command_failed",
      });
      expect(environment).toHaveBeenCalledOnce();
    } finally {
      await server.close();
      await service.shutdownAll();
    }
  });

  it("serves composer commands for a workspace without opening a session", async () => {
    const cwd = await workspaceWithSessions();
    const composerCommands = vi.fn(async (_workspace: string) => ({
      success: true as const,
      data: {
        commands: [
          { name: "skill:review", description: "Review files", source: "skill", group: "skill" },
        ],
        revision: "test-revision",
      },
    }));
    const fakeService = {
      composerCommands,
      liveSessions: () => [],
    } as unknown as NodeSessionService;
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, fakeService, sessionRepository);

    const response = await server.inject({
      method: "GET",
      url: `/api/composer/commands?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      revision: "test-revision",
      commands: [{ name: "skill:review", source: "skill" }],
    });
    expect(composerCommands).toHaveBeenCalledWith(cwd);
    expect(fakeService.liveSessions(cwd)).toEqual([]);
    await server.close();
  });

  it("accepts client message IDs idempotently and rejects reuse with different content", async () => {
    const cwd = await workspaceWithSessions("prompt-idempotency");
    const command = vi.fn(async () => ({ success: true }));
    const fakeService = {
      command,
      liveSessions: () => [],
    } as unknown as NodeSessionService;
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, fakeService, sessionRepository);
    const id = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const url = `/api/sessions/prompt-idempotency/prompts?cwd=${encodeURIComponent(cwd)}`;

    const first = await server.inject({
      method: "POST",
      url,
      payload: { message: "status", client_message_id: id },
    });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ ok: true, status: "accepted", client_message_id: id });
    const duplicate = await server.inject({
      method: "POST",
      url,
      payload: { message: "status", client_message_id: id },
    });
    expect(duplicate.statusCode).toBe(202);
    expect(duplicate.json()).toMatchObject({ ok: true, status: "accepted", client_message_id: id });
    expect(command).toHaveBeenCalledTimes(1);

    const conflict = await server.inject({
      method: "POST",
      url,
      payload: { message: "other text", client_message_id: id },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: "client_message_id_conflict" });
    const statusResponse = await server.inject({
      method: "GET",
      url: `/api/sessions/prompt-idempotency/prompt-requests/${id}?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(statusResponse.json()).toMatchObject({ status: "accepted", client_message_id: id });
    await server.close();
  });

  it("serializes distinct prompt IDs for a session and blocks the next send until association resolves", async () => {
    const cwd = await workspaceWithSessions("prompt-serialized");
    let releaseCommand!: () => void;
    const command = vi.fn(
      () =>
        new Promise<{ success: boolean }>((resolve) => {
          releaseCommand = () => resolve({ success: true });
        }),
    );
    const fakeService = {
      command,
      liveSessions: () => [],
    } as unknown as NodeSessionService;
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, fakeService, sessionRepository);
    const firstId = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const secondId = "91d824aa-51d3-4f63-839c-09e021b7970b";
    const url = `/api/sessions/prompt-serialized/prompts?cwd=${encodeURIComponent(cwd)}`;

    const first = server.inject({
      method: "POST",
      url,
      payload: { message: "status", client_message_id: firstId },
    });
    await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    const second = server.inject({
      method: "POST",
      url,
      payload: { message: "status", client_message_id: secondId },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(command).toHaveBeenCalledTimes(1);

    releaseCommand();
    expect((await first).statusCode).toBe(202);
    const blocked = await second;
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({
      code: "prompt_request_in_flight",
      blocking_client_message_id: firstId,
    });
    expect(command).toHaveBeenCalledTimes(1);
    await server.close();
  });

  it("distinguishes a missing receipt in an existing session from a missing session", async () => {
    const cwd = await workspaceWithSessions("receipt-session");
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, nodeSessionService, sessionRepository);
    const id = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const get = (session: string, suffix: string, method: "GET" | "POST") =>
      server.inject({
        method,
        url: `/api/sessions/${session}/prompt-requests/${id}${suffix}?cwd=${encodeURIComponent(cwd)}`,
      });
    try {
      for (const [method, suffix] of [
        ["GET", ""],
        ["POST", "/dismiss"],
      ] as const) {
        const existing = await get("receipt-session", suffix, method);
        const missing = await get("missing-session", suffix, method);
        expect(existing.statusCode).toBe(404);
        expect(existing.json()).toMatchObject({ code: "prompt_request_not_found" });
        expect(missing.statusCode).toBe(404);
        expect(missing.json()).toMatchObject({ code: "not_found" });
      }
    } finally {
      await server.close();
    }
  });

  it("ends an unconfirmed wait after restart and only dispatches the new ID", async () => {
    const sessionId = "prompt-after-crash";
    const cwd = await workspaceWithSessions(sessionId);
    const oldId = "8fd824aa-51d3-4f63-839c-09e021b7970b";
    const newId = "91d824aa-51d3-4f63-839c-09e021b7970b";
    const beforeCrash = new PromptRequestRepository(
      sessionRepository,
      "server-before-crash",
      titleStore,
    );
    await beforeCrash.withSessionMutationLock(cwd, sessionId, () =>
      beforeCrash.prepare(cwd, sessionId, oldId, "original"),
    );
    const command = vi
      .fn<NodeSessionService["command"]>()
      .mockResolvedValueOnce({ success: false, code: "busy", error: "Worker still busy" })
      .mockResolvedValueOnce({ success: true });
    const service = { command, liveSessions: () => [] } as unknown as NodeSessionService;
    const restarted = new PromptRequestRepository(
      sessionRepository,
      "server-after-crash",
      titleStore,
    );
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, service, sessionRepository, undefined, undefined, undefined, {
      promptSubmissions: new PromptSubmissionService(service, sessionRepository, restarted),
    });
    const base = `/api/sessions/${sessionId}`;
    const query = `?cwd=${encodeURIComponent(cwd)}`;
    const submit = (id: string, message: string) =>
      server.inject({
        method: "POST",
        url: `${base}/prompts${query}`,
        payload: { client_message_id: id, message },
      });
    const statusUrl = `${base}/prompt-requests/${oldId}`;
    const status = () => server.inject({ method: "GET", url: statusUrl + query });
    const dismiss = () => server.inject({ method: "POST", url: statusUrl + "/dismiss" + query });

    try {
      expect((await submit(newId, "new")).json()).toMatchObject({
        code: "prompt_request_in_flight",
        blocking_client_message_id: oldId,
      });
      expect((await status()).json()).toMatchObject({
        status: "indeterminate",
        error_code: "server_restarted_before_confirmation",
      });
      expect(command).not.toHaveBeenCalled();

      const dismissed = await dismiss();
      expect(dismissed.statusCode).toBe(200);
      expect(dismissed.json()).toMatchObject({
        status: "indeterminate",
        client_message_id: oldId,
        dismissed_at: expect.any(String),
      });
      expect((await dismiss()).json()).toEqual(dismissed.json());
      expect((await status()).json()).toEqual(dismissed.json());
      expect((await submit(oldId, "original")).json()).toMatchObject({
        status: "indeterminate",
        dismissed_at: dismissed.json().dismissed_at,
      });
      expect((await submit(oldId, "changed")).statusCode).toBe(409);

      // The Worker still owns admission; dismissing a ledger record cannot override a busy lane.
      expect((await submit(newId, "new")).json()).toMatchObject({
        code: "busy",
        status: "rejected",
      });
      expect((await submit(newId, "new")).statusCode).toBe(202);
      expect(command.mock.calls).toEqual([
        [sessionId, cwd, "prompt", { client_message_id: newId, message: "new" }],
        [sessionId, cwd, "prompt", { client_message_id: newId, message: "new" }],
      ]);

      // A late durable write can still confirm the original ID.
      await writeSessionFixture(cwd, sessionId, [
        {
          id: "late-entry",
          message: {
            role: "user",
            client_message_id: oldId,
            prompt_content_sha256: createHash("sha256").update("original").digest("hex"),
          },
        },
      ]);
      expect((await status()).json()).toMatchObject({
        status: "persisted",
        durable_message_id: "late-entry",
      });
      expect(command).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it("generates an AI title for an existing session and 404s unknown sessions", async () => {
    const cwd = await workspaceWithSessions("session-title");
    const aiTitleService = {
      async generateTitle(workspace: string, sessionId: string) {
        expect(workspace).toBe(cwd);
        expect(sessionId).toBe("session-title");
        return "AI 标题";
      },
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const ok = await server.inject({
      method: "POST",
      url: `/api/sessions/session-title/title?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, title: "AI 标题", revision: 1 });
    const missing = await server.inject({
      method: "POST",
      url: `/api/sessions/no-such/title?cwd=${encodeURIComponent(cwd)}`,
    });

    expect(missing.statusCode).toBe(404);
    await server.close();
  });

  it("persists the generated AI title server-side without a client PUT", async () => {
    const cwd = await workspaceWithSessions("session-title-persist");
    const aiTitleService = {
      async generateTitle() {
        return "AI 自动标题";
      },
    };
    const server = Fastify({ logger: false });
    registerSessionReadRoutes(server, sessionRepository, nodeSessionService);
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const response = await server.inject({
      method: "POST",
      url: `/api/sessions/session-title-persist/title?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, title: "AI 自动标题", revision: 1 });
    // No client PUT involved: the title is already on disk and in the list.
    expect(await titleRepository.getTitleEntry(cwd, "session-title-persist")).toEqual({
      title: "AI 自动标题",
      revision: 1,
    });
    const listed = await server.inject({
      method: "GET",
      url: `/api/sessions?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(
      (listed.json() as Array<{ id: string; name: string | null }>).find(
        (s) => s.id === "session-title-persist",
      )?.name,
    ).toBe("AI 自动标题");
    await server.close();
  });

  it("does not persist when AI title generation returns null", async () => {
    const cwd = await workspaceWithSessions("session-title-null");
    const aiTitleService = {
      async generateTitle() {
        return null;
      },
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const response = await server.inject({
      method: "POST",
      url: `/api/sessions/session-title-null/title?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, title: null });
    expect(await titleRepository.getTitleEntry(cwd, "session-title-null")).toBeNull();
    await server.close();
  });

  it("refuses a generation that finished after a later manual title write", async () => {
    const cwd = await workspaceWithSessions("session-title-race");
    let release!: (title: string) => void;
    const aiTitleService = {
      generateTitle: () =>
        new Promise<string>((done) => {
          release = done;
        }),
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const url = `/api/sessions/session-title-race/title?cwd=${encodeURIComponent(cwd)}`;
    try {
      const slow = server.inject({ method: "POST", url, payload: {} });
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      const put = await server.inject({ method: "PUT", url, payload: { title: "用户标题" } });
      expect(put.statusCode).toBe(200);
      release("生成的标题");
      expect((await slow).json()).toEqual({ ok: true, title: null, superseded: true });
      expect(await titleRepository.getTitleEntry(cwd, "session-title-race")).toEqual({
        title: "用户标题",
        revision: 1,
      });
    } finally {
      await server.close();
    }
  });

  it("refuses a manual title request while the session is running", async () => {
    const cwd = await workspaceWithSessions("session-busy");
    const generateTitle = vi.fn(async () => "AI 标题");
    const service = {
      sessionBusy: () => true,
      liveSessions: () => [],
    } as unknown as NodeSessionService;
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, service, sessionRepository, { generateTitle } as never);
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/sessions/session-busy/title?cwd=${encodeURIComponent(cwd)}`,
        payload: { manual: true },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ ok: false, code: "session_busy" });
      expect(generateTitle).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("leaves the automatic title request unaffected by a busy session", async () => {
    const cwd = await workspaceWithSessions("session-busy-auto");
    const generateTitle = vi.fn(async () => "AI 标题");
    const service = {
      sessionBusy: () => true,
      liveSessions: () => [],
    } as unknown as NodeSessionService;
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(server, service, sessionRepository, { generateTitle } as never);
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/sessions/session-busy-auto/title?cwd=${encodeURIComponent(cwd)}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, title: "AI 标题", revision: 1 });
      expect(generateTitle).toHaveBeenCalledOnce();
    } finally {
      await server.close();
    }
  });

  it("does not resurrect a title when the session is deleted between the existence check and the write", async () => {
    const cwd = await workspaceWithSessions("session-delete-race");
    const sessionFile = sessionFixturePath(cwd, "session-delete-race");
    // A delete that lands after the route's existence check and before the
    // write: the delete route removes the session file, then clears the title
    // store. Both happen here at the exact interleaving under test.
    class DeleteLandsBeforeWrite extends SessionTitleRepository {
      override async commitGeneratedTitle(
        ...args: Parameters<SessionTitleRepository["commitGeneratedTitle"]>
      ) {
        await rm(sessionFile);
        await this.deleteTitle(cwd, "session-delete-race");
        return super.commitGeneratedTitle(...args);
      }
    }
    const titles = new DeleteLandsBeforeWrite(titleStore);
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      {
        async generateTitle() {
          return "AI 标题";
        },
      } as never,
      titles,
    );
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/sessions/session-delete-race/title?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, title: null, deleted: true });
      expect(await titleRepository.getTitleEntry(cwd, "session-delete-race")).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("fills an empty title from the first message without replacing a stored one", async () => {
    const cwd = await workspaceWithSessions("session-title-init");
    const server = app();
    const url = `/api/sessions/session-title-init/title?cwd=${encodeURIComponent(cwd)}`;
    try {
      const typed = await server.inject({
        method: "PUT",
        url,
        payload: { title: "手写标题", mode: "override" },
      });
      expect(typed.json()).toEqual({ ok: true, applied: true, title: "手写标题" });
      // A second browser backfills history with empty localStorage and derives
      // its own name; that name must not replace the stored title.
      const derived = await server.inject({
        method: "PUT",
        url,
        payload: { title: "首条消息", mode: "initialize" },
      });
      expect(derived.json()).toEqual({ ok: true, applied: false, title: "手写标题" });
      const listed = await server.inject({
        method: "GET",
        url: `/api/sessions?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(
        (listed.json() as Array<{ id: string; name: string | null }>).find(
          (s) => s.id === "session-title-init",
        )?.name,
      ).toBe("手写标题");
    } finally {
      await server.close();
    }
  });

  it("lets a manual regenerate replace an automatic title that finished first", async () => {
    const cwd = await workspaceWithSessions("session-title-priority");
    const releases: Array<(title: string) => void> = [];
    const aiTitleService = {
      generateTitle: () =>
        new Promise<string>((done) => {
          releases.push(done);
        }),
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const url = `/api/sessions/session-title-priority/title?cwd=${encodeURIComponent(cwd)}`;
    try {
      const automatic = Promise.resolve(server.inject({ method: "POST", url, payload: {} }));
      await vi.waitFor(() => expect(releases).toHaveLength(1));
      const manual = Promise.resolve(
        server.inject({ method: "POST", url, payload: { manual: true } }),
      );
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      // The automatic generation returns first, but the user has asked again.
      releases[0]!("自动标题");
      expect((await automatic).json()).toEqual({ ok: true, title: null, superseded: true });
      releases[1]!("手动标题");
      expect((await manual).json()).toEqual({ ok: true, title: "手动标题", revision: 1 });
      expect(await titleRepository.getTitleEntry(cwd, "session-title-priority")).toMatchObject({
        title: "手动标题",
        revision: 1,
      });
    } finally {
      for (const release of releases) release("");
      await server.close();
    }
  });

  it("writes nothing when the session disappears while the title generates", async () => {
    const cwd = await workspaceWithSessions("session-vanished");
    const aiTitleService = {
      async generateTitle() {
        await rm(sessionFixturePath(cwd, "session-vanished"));
        return "AI 标题";
      },
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    try {
      const response = await server.inject({
        method: "POST",
        url: `/api/sessions/session-vanished/title?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, title: null, deleted: true });
      expect(await titleRepository.getTitleEntry(cwd, "session-vanished")).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("overwrites an existing title on a manual regenerate and bumps the revision", async () => {
    const cwd = await workspaceWithSessions("session-manual");
    const aiTitleService = {
      async generateTitle() {
        return "AI 新标题";
      },
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const url = `/api/sessions/session-manual/title?cwd=${encodeURIComponent(cwd)}`;
    try {
      expect(
        (await server.inject({ method: "PUT", url, payload: { title: "旧标题" } })).json(),
      ).toEqual({ ok: true, applied: true, title: "旧标题" });
      const response = await server.inject({ method: "POST", url, payload: { manual: true } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, title: "AI 新标题", revision: 2 });
      expect(await titleRepository.getTitleEntry(cwd, "session-manual")).toMatchObject({
        title: "AI 新标题",
        revision: 2,
      });
    } finally {
      await server.close();
    }
  });

  it("accepts a title PUT for a live session before its file exists on disk", async () => {
    const cwd = await workspaceWithSessions();
    const server = app();
    const created = await server.inject({ method: "POST", url: "/api/sessions", payload: { cwd } });
    expect(created.statusCode).toBe(201);
    const sessionId = created.json().id as string;
    expect(
      (await nodeSessionService.liveSessions(cwd)).some((session) => session.id === sessionId),
    ).toBe(true);
    const put = await server.inject({
      method: "PUT",
      url: `/api/sessions/${sessionId}/title?cwd=${encodeURIComponent(cwd)}`,
      payload: { title: "live session title" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ ok: true, title: "live session title" });
    await server.close();
  }, 20_000);

  it("rejects a title request for an invalid workspace with 403", async () => {
    const aiTitleService = {
      async generateTitle() {
        throw new Error("must not be reached");
      },
    };
    const server = Fastify({ logger: false });
    registerNodeSessionRoutes(
      server,
      nodeSessionService,
      sessionRepository,
      aiTitleService as never,
    );
    const response = await server.inject({
      method: "POST",
      url: "/api/sessions/session-title/title?cwd=/definitely/not/a/workspace",
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ ok: false, code: "workspace_invalid" });
    await server.close();
  });

  it("returns 404 when the title service is not configured", async () => {
    const cwd = await workspaceWithSessions("session-title");
    const server = app();
    const response = await server.inject({
      method: "POST",
      url: `/api/sessions/session-title/title?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.statusCode).toBe(404);
    await server.close();
  });

  it("maps stable Core runtime failures to actionable HTTP responses", async () => {
    for (const [code, statusCode] of [
      ["project_trust_required", 409],
      ["runtime_workspace_mismatch", 409],
      ["session_in_use", 409],
      ["runtime_busy", 409],
      ["runtime_initialization_failed", 422],
      ["runtime_capacity_exceeded", 429],
      ["agent_turn_capacity_exceeded", 429],
      ["runtime_evicted", 410],
      ["runtime_not_found", 404],
    ] as const) {
      const service = {
        async create() {
          return {
            error: "Core runtime failure",
            code,
            diagnostics: [{ type: "error", message: "detail" }],
          };
        },
      } as unknown as NodeSessionService;
      const server = Fastify({ logger: false });
      registerNodeSessionRoutes(server, service, sessionRepository);
      const response = await server.inject({
        method: "POST",
        url: "/api/sessions",
        payload: { cwd: "/tmp/workspace" },
      });
      expect(response.statusCode).toBe(statusCode);
      expect(response.json()).toMatchObject({
        ok: false,
        code,
        diagnostics: [{ message: "detail" }],
      });
      await server.close();
    }
  });

  it("lists an active blank session and switches repeatedly between persisted sessions", async () => {
    const cwd = await workspaceWithSessions("session-a", "session-b");
    const server = app();
    const created = await server.inject({ method: "POST", url: "/api/sessions", payload: { cwd } });
    expect(created.statusCode).toBe(201);
    const blankId = created.json().id as string;
    const secondCreated = await server.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { cwd },
    });
    expect(secondCreated.statusCode).toBe(201);
    const secondBlankId = secondCreated.json().id as string;

    const listed = await server.inject({
      method: "GET",
      url: `/api/sessions?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(listed.json().map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining([blankId, secondBlankId, "session-a", "session-b"]),
    );

    for (const id of ["session-a", "session-b", "session-a"]) {
      const state = await server.inject({
        method: "GET",
        url: `/api/sessions/${id}/state?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(state.statusCode).toBe(200);
      expect(state.json()).toMatchObject({ ok: true, id });
    }
    await server.close();
  }, 20_000);

  it("serves whole-session stats for an idle session by folding its JSONL", async () => {
    const cwd = await workspaceWithSessions("session-a");
    await writeSessionFixture(cwd, "session-a", [
      {
        id: "u1",
        message: { role: "user", content: [{ type: "text", text: "hello" }] },
      },
      {
        id: "a1",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "t1", name: "read" }],
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      },
      {
        id: "r1",
        message: {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "read",
          content: [{ type: "text", text: "ok" }],
        },
      },
      {
        id: "a2",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
          usage: {
            input: 5,
            output: 3,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 8,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      },
    ]);
    const server = app();

    const res = await server.inject({
      method: "GET",
      url: `/api/sessions/session-a/stats?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.stats).toMatchObject({
      userMessages: 1,
      assistantMessages: 2,
      toolCalls: 1,
      toolResults: 1,
      totalMessages: 4,
      tokens: { input: 15, output: 5, cacheRead: 0, cacheWrite: 0, total: 20 },
    });

    const missing = await server.inject({
      method: "GET",
      url: `/api/sessions/no-such/stats?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
  });

  it("does not re-add a hidden AI-title session merely because it was resumed", async () => {
    const cwd = await workspaceWithSessions();
    const sessionId = "hidden-title-runtime";
    await writeSessionFixture(cwd, sessionId, [
      {
        id: "title-prompt",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: `${AI_TITLE_PROMPT_INSTRUCTION}\n\nConversation:\nuser: hidden`,
            },
          ],
        },
      },
    ]);
    await registry.register(cwd, sessionId, sessionFixturePath(cwd, sessionId), {
      purpose: "subagent",
    });
    const server = app();

    const resumed = await server.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/resume?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(resumed.statusCode).toBe(200);
    expect((await nodeSessionService.liveSessions(cwd)).map((session) => session.id)).toContain(
      sessionId,
    );

    const listed = await server.inject({
      method: "GET",
      url: `/api/sessions?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(
      (listed.json() as Array<{ id: string }>).some((session) => session.id === sessionId),
    ).toBe(false);
    await server.close();
  }, 20_000);

  it("serves older history pages from an opaque cursor and rejects invalid pagination", async () => {
    const cwd = await workspaceWithSessions("session-page");
    await writeSessionFixture(
      cwd,
      "session-page",
      ["m1", "m2", "m3"].map((id) => ({
        id,
        message: { role: "user", content: id },
      })),
    );
    const server = app();

    const [first, index] = await Promise.all([
      server.inject({
        method: "GET",
        url: `/api/sessions/session-page/messages?cwd=${encodeURIComponent(cwd)}&limit=2`,
      }),
      server.inject({
        method: "GET",
        url: `/api/sessions/session-page/messages/index?cwd=${encodeURIComponent(cwd)}`,
      }),
    ]);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      messages: [
        { content: [{ type: "text", text: "m2" }] },
        { content: [{ type: "text", text: "m3" }] },
      ],
      has_more: true,
      next_cursor: expect.any(String),
      snapshot_version: expect.any(String),
    });

    expect(first.json().messages.map((message: { id: string }) => message.id)).toEqual([
      "m2",
      "m3",
    ]);
    expect(nodeSessionService.processCount).toBe(0);
    const cursor = first.json().next_cursor as string;
    const second = await server.inject({
      method: "GET",
      url: `/api/sessions/session-page/messages?cwd=${encodeURIComponent(cwd)}&before=${encodeURIComponent(cursor)}&limit=2`,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({
      messages: [{ id: "m1" }],
      has_more: false,
      next_cursor: null,
    });

    expect(index.statusCode).toBe(200);
    expect(index.json()).toMatchObject({
      messages: [
        { id: "m1", text: "m1", before: expect.any(String) },
        { id: "m2", text: "m2", before: expect.any(String) },
        { id: "m3", text: "m3", before: expect.any(String) },
      ],
      snapshot_version: expect.any(String),
    });

    expect(
      (
        await server.inject({
          method: "GET",
          url: `/api/sessions/session-page/messages?cwd=${encodeURIComponent(cwd)}&limit=0`,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: "GET",
          url: `/api/sessions/session-page/messages?cwd=${encodeURIComponent(cwd)}&before=not-a-cursor`,
        })
      ).statusCode,
    ).toBe(400);
    await server.close();
  });

  it("forwards persisted trajectory metadata in history messages", async () => {
    const cwd = await workspaceWithSessions("session-metadata");
    await writeSessionFixture(cwd, "session-metadata", [
      {
        id: "a1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          details: { rows: 3 },
          presentationRole: "final",
          turnId: "turn-1",
          runId: "run-1",
          itemId: "item-1",
          revision: 2,
          sequence: 7,
          classificationSource: "explicit",
        },
      },
    ]);
    const server = app();
    const response = await server.inject({
      method: "GET",
      url: `/api/sessions/session-metadata/messages?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().messages[0]).toMatchObject({
      details: { rows: 3 },
      presentationRole: "final",
      turnId: "turn-1",
      runId: "run-1",
      itemId: "item-1",
      revision: 2,
      sequence: 7,
      classificationSource: "explicit",
    });
    await server.close();
  });

  it("paginates the session index without losing rows when timestamps tie", async () => {
    const ids = Array.from(
      { length: 35 },
      (_, index) => `session-${String(index).padStart(2, "0")}`,
    );
    const cwd = await workspaceWithSessions(...ids);
    const server = app();

    const first = await server.inject({
      method: "GET",
      url: `/api/sessions?cwd=${encodeURIComponent(cwd)}&limit=20`,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ has_more: true, next_cursor: expect.any(String) });
    expect(first.json().sessions).toHaveLength(20);

    const second = await server.inject({
      method: "GET",
      url: `/api/sessions?cwd=${encodeURIComponent(cwd)}&limit=20&cursor=${encodeURIComponent(first.json().next_cursor)}`,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ has_more: false, next_cursor: null });
    expect(second.json().sessions).toHaveLength(15);
    expect(
      new Set(
        [...first.json().sessions, ...second.json().sessions].map(
          (session: { id: string }) => session.id,
        ),
      ).size,
    ).toBe(35);
    expect(
      (
        await server.inject({
          method: "GET",
          url: `/api/sessions?cwd=${encodeURIComponent(cwd)}&limit=0`,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: "GET",
          url: `/api/sessions?cwd=${encodeURIComponent(cwd)}&cursor=broken`,
        })
      ).statusCode,
    ).toBe(400);
    await server.close();
  });

  it("enforces busy status and owns fork, interaction, commands, model, export, and exact delete routes", async () => {
    const cwd = await workspaceWithSessions("session-a", "session-b");
    vi.spyOn(nodeSessionService, "configure").mockResolvedValue({
      success: true,
      model: "openrouter/openai/gpt-5.1",
    });
    vi.spyOn(nodeSessionService, "command").mockImplementation(async (_id, _cwd, type) =>
      type === "compact"
        ? { success: false, code: "busy" }
        : type === "get_commands"
          ? { success: true, data: { commands: [{ name: "review", source: "skill" }] } }
          : { success: true },
    );
    vi.spyOn(nodeSessionService, "notify").mockResolvedValue({ success: true });
    vi.spyOn(nodeSessionService, "fork").mockResolvedValue({
      success: true,
      sessionId: "session-b",
    });
    const server = app();
    const query = `cwd=${encodeURIComponent(cwd)}`;

    expect(
      (await server.inject({ method: "GET", url: `/api/sessions/session-a/state?${query}` }))
        .statusCode,
    ).toBe(200);
    const model = await server.inject({
      method: "POST",
      url: `/api/sessions/session-a/model?${query}`,
      payload: { model: "openrouter/openai/gpt-5.1", thinking: "high" },
    });
    expect(model.statusCode).toBe(200);
    expect(model.json()).toMatchObject({ ok: true, model: "openrouter/openai/gpt-5.1" });

    const commands = await server.inject({
      method: "GET",
      url: `/api/sessions/session-a/commands?${query}`,
    });
    expect(commands.json()).toMatchObject({ commands: [{ name: "review", source: "skill" }] });
    const interaction = await server.inject({
      method: "POST",
      url: `/api/sessions/session-a/interactions/question-1?${query}`,
      payload: { confirmed: true },
    });
    expect(interaction.statusCode).toBe(200);

    const exported = await server.inject({
      method: "GET",
      url: `/api/sessions/session-a/export?${query}&format=html`,
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-disposition"]).toContain("session-session-");
    expect(exported.body).toContain("&lt;hello session-a&gt;");

    const forked = await server.inject({
      method: "POST",
      url: `/api/sessions/session-a/fork?${query}`,
      payload: { entry_id: "entry-7" },
    });
    expect(forked.statusCode, forked.body).toBe(200);
    expect(forked.json().id).not.toBe("session-a");

    const prompt = await server.inject({
      method: "POST",
      url: `/api/sessions/${forked.json().id}/prompts?${query}`,
      payload: { message: "hold", client_message_id: "3b7f2a1c-8d4e-4f5a-9b6c-0d1e2f3a4b5c" },
    });
    expect(prompt.statusCode).toBe(202);
    const compact = await server.inject({
      method: "POST",
      url: `/api/sessions/${forked.json().id}/compact?${query}`,
    });
    expect(compact.statusCode).toBe(409);
    expect(compact.json()).toMatchObject({ code: "busy" });
    const createWhileBusy = await server.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { cwd },
    });
    expect(createWhileBusy.statusCode).toBe(201);
    expect(createWhileBusy.json().id).toEqual(expect.any(String));
    await server.inject({
      method: "POST",
      url: `/api/sessions/${forked.json().id}/abort?${query}`,
    });

    const deleted = await server.inject({
      method: "DELETE",
      url: `/api/sessions/session-b?${query}`,
    });
    expect(deleted.statusCode).toBe(200);
    // Deletion hides the current session durably.
    expect((await sessionRepository.list(cwd)).some((row) => row.id === "session-b")).toBe(false);
    await expect(readFile(sessionFixturePath(cwd, "session-a"), "utf8")).resolves.toContain(
      '"id":"session-a"',
    );
    // Deleting a session that never existed is idempotent success (ghost).
    const ghost = await server.inject({
      method: "DELETE",
      url: `/api/sessions/ghost-no-such?${query}`,
    });
    expect(ghost.statusCode).toBe(200);
    expect(ghost.json()).toMatchObject({ ok: true });

    expect(nodeSessionService.configure).toHaveBeenCalledWith(
      "session-a",
      cwd,
      "openrouter/openai/gpt-5.1",
      "high",
    );
    expect(nodeSessionService.notify).toHaveBeenCalledWith(
      "session-a",
      cwd,
      "extension_ui_response",
      { id: "question-1", confirmed: true },
    );
    expect(nodeSessionService.fork).toHaveBeenCalledWith("session-a", cwd, "entry-7");
    await server.close();
  }, 20_000);

  it("returns runtime command errors and cancellations instead of disguising them as an empty command list", async () => {
    for (const [mode, statusCode, code] of [
      ["commands-error", 502, "commands_failed"],
      ["commands-cancelled", 409, "cancelled"],
    ] as const) {
      vi.spyOn(nodeSessionService, "command").mockResolvedValue(
        mode === "commands-error"
          ? { success: false, code: "commands_failed", error: "unavailable" }
          : { success: false, code: "cancelled", error: "cancelled" },
      );
      const cwd = await workspaceWithSessions(`session-${mode}`);
      const server = app();
      const response = await server.inject({
        method: "GET",
        url: `/api/sessions/session-${mode}/commands?cwd=${encodeURIComponent(cwd)}`,
      });
      expect(response.statusCode).toBe(statusCode);
      expect(response.json()).toMatchObject({ ok: false, code });
      await server.close();
      vi.restoreAllMocks();
    }
  });

  it("returns an empty optional command list for a stale session id", async () => {
    const cwd = await workspaceWithSessions("session-current");
    const server = app();
    const response = await server.inject({
      method: "GET",
      url: `/api/sessions/session-stale/commands?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ commands: [] });
    await server.close();
  });

  it("persists session titles and surfaces them in the session list", async () => {
    const cwd = await workspaceWithSessions("session-a", "session-b");
    const server = app();
    const query = `cwd=${encodeURIComponent(cwd)}`;

    // No titles initially: the list has no names.
    const before = await server.inject({ method: "GET", url: `/api/sessions?${query}` });
    const beforeList = before.json() as Array<{ id: string; name: string | null }>;
    expect(beforeList.find((s) => s.id === "session-a")?.name ?? null).toBeNull();

    // Set a title for session-a.
    const put = await server.inject({
      method: "PUT",
      url: `/api/sessions/session-a/title?${query}`,
      payload: { title: "蛋白质工程分析" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ ok: true, title: "蛋白质工程分析" });

    // The list now carries the persisted name.
    const after = await server.inject({ method: "GET", url: `/api/sessions?${query}` });
    const afterList = after.json() as Array<{ id: string; name: string | null }>;
    expect(afterList.find((s) => s.id === "session-a")?.name).toBe("蛋白质工程分析");
    expect(afterList.find((s) => s.id === "session-b")?.name ?? null).toBeNull();

    // Upsert overwrites.
    await server.inject({
      method: "PUT",
      url: `/api/sessions/session-a/title?${query}`,
      payload: { title: "新标题" },
    });
    const updated = await server.inject({ method: "GET", url: `/api/sessions?${query}` });
    expect(
      (updated.json() as Array<{ id: string; name: string | null }>).find(
        (s) => s.id === "session-a",
      )?.name,
    ).toBe("新标题");
    await server.close();
  });

  it("validates title payloads and workspace ownership", async () => {
    const cwd = await workspaceWithSessions("session-a");
    const server = app();
    const query = `cwd=${encodeURIComponent(cwd)}`;

    const empty = await server.inject({
      method: "PUT",
      url: `/api/sessions/session-a/title?${query}`,
      payload: { title: "   " },
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ code: "invalid_request" });

    const tooLong = await server.inject({
      method: "PUT",
      url: `/api/sessions/session-a/title?${query}`,
      payload: { title: "x".repeat(101) },
    });
    expect(tooLong.statusCode).toBe(400);

    const missing = await server.inject({
      method: "PUT",
      url: `/api/sessions/ghost-no-such/title?${query}`,
      payload: { title: "ok" },
    });
    expect(missing.statusCode).toBe(404);

    const badWorkspace = await server.inject({
      method: "PUT",
      url: `/api/sessions/session-a/title?cwd=${encodeURIComponent("/no/such/workspace")}`,
      payload: { title: "ok" },
    });
    expect(badWorkspace.statusCode).toBe(403);
    await server.close();
  });

  it("rejects a late title PUT after Core deletion even if SQLite rejected the tombstone", async () => {
    const sessionId = "session-title-overload";
    const cwd = await workspaceWithSessions(sessionId);
    await titleRepository.setTitle(cwd, sessionId, "original");
    const server = app();
    server.setErrorHandler(defaultErrorHandler);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const remove = vi.spyOn(nodeSessionService, "delete").mockImplementationOnce(async () => {
      await gate;
      return { success: true };
    });
    const put = vi.spyOn(titleRepository, "setTitle");
    vi.spyOn(titleStore, "run").mockRejectedValueOnce(
      new SqliteAdmissionError("SQLITE_OVERLOADED"),
    );
    const query = new URLSearchParams({ cwd });
    const deletion = Promise.resolve(
      server.inject({
        method: "DELETE",
        url: `/api/sessions/${sessionId}?${query}`,
      }),
    );
    try {
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      const rename = Promise.resolve(
        server.inject({
          method: "PUT",
          url: `/api/sessions/${sessionId}/title?${query}`,
          payload: { title: "late PUT" },
        }),
      );
      await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
      release();
      expect((await deletion).statusCode).toBe(503);
      expect((await rename).statusCode).toBe(404);
      expect(await titleRepository.getTitleEntry(cwd, sessionId)).toBeNull();
    } finally {
      release();
      await deletion;
      await server.close();
    }
  });

  it("clears the persisted title when the session is deleted", async () => {
    const cwd = await workspaceWithSessions("session-a");
    const server = app();
    const query = `cwd=${encodeURIComponent(cwd)}`;
    await server.inject({
      method: "PUT",
      url: `/api/sessions/session-a/title?${query}`,
      payload: { title: "gone soon" },
    });

    const deleted = await server.inject({
      method: "DELETE",
      url: `/api/sessions/session-a?${query}`,
    });
    expect(deleted.statusCode).toBe(200);

    const list = await server.inject({ method: "GET", url: `/api/sessions?${query}` });
    const sessions = list.json() as Array<{ id: string; name: string | null }>;
    expect(sessions.some((s) => s.id === "session-a" && s.name === "gone soon")).toBe(false);

    expect(await titleRepository.getTitleEntry(cwd, "session-a")).toBeNull();
    await server.close();
  });
});

it("requires a submission ID on the new prompt endpoint", async () => {
  const cwd = await workspaceWithSessions("prompt-v2");
  const command = vi.fn(async () => ({ success: true }));
  const server = Fastify();
  registerNodeSessionRoutes(
    server,
    { command, liveSessions: () => [] } as unknown as NodeSessionService,
    sessionRepository,
  );
  const url = `/api/sessions/prompt-v2/prompts?cwd=${encodeURIComponent(cwd)}`;
  try {
    expect(
      (await server.inject({ method: "POST", url, payload: { message: "hello" } })).statusCode,
    ).toBe(400);
    expect(command).not.toHaveBeenCalled();
    const payload = { message: "hello", client_message_id: "8fd824aa-51d3-4f63-839c-09e021b7970b" };
    expect((await server.inject({ method: "POST", url, payload })).statusCode).toBe(202);
    expect(command).toHaveBeenCalledTimes(1);
  } finally {
    await server.close();
  }
});

describe("session create idempotency", () => {
  const create = (server: Fastify.FastifyInstance, payload: Record<string, unknown>) =>
    server.inject({ method: "POST", url: "/api/sessions", payload });

  it("returns the first session for a repeated key and a second one for a new key", async () => {
    const cwd = await workspaceWithSessions();
    const server = app();
    try {
      const first = await create(server, { cwd, idempotencyKey: "retry-key-1" });
      expect(first.statusCode).toBe(201);
      const replay = await create(server, { cwd, idempotencyKey: "retry-key-1" });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({ id: first.json().id, cwd });
      expect((await nodeSessionService.liveSessions(cwd)).map((session) => session.id)).toEqual([
        first.json().id,
      ]);

      const different = await create(server, { cwd, idempotencyKey: "retry-key-2" });
      expect(different.statusCode).toBe(201);
      expect(different.json().id).not.toBe(first.json().id);
      expect(await nodeSessionService.liveSessions(cwd)).toHaveLength(2);
    } finally {
      await server.close();
    }
  }, 20_000);

  it("starts one session when the same key arrives concurrently", async () => {
    const cwd = await workspaceWithSessions();
    const server = app();
    try {
      const [left, right] = await Promise.all([
        create(server, { cwd, idempotencyKey: "concurrent-key" }),
        create(server, { cwd, idempotencyKey: "concurrent-key" }),
      ]);
      expect([left.statusCode, right.statusCode].sort()).toEqual([200, 201]);
      expect(left.json().id).toBe(right.json().id);
      expect((await nodeSessionService.liveSessions(cwd)).map((session) => session.id)).toEqual([
        left.json().id,
      ]);
    } finally {
      await server.close();
    }
  }, 20_000);

  it("ignores an expired mapping instead of adopting its session", async () => {
    const cwd = await workspaceWithSessions();
    const server = app();
    try {
      const first = await create(server, { cwd, idempotencyKey: "expired-key" });
      expect(first.statusCode).toBe(201);
      await writeFile(
        workspaceFile(cwd, "session-creates.jsonl"),
        JSON.stringify({
          idempotency_key: "expired-key",
          session_id: first.json().id,
          created_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
        }) + "\n",
      );
      const second = await create(server, { cwd, idempotencyKey: "expired-key" });
      expect(second.statusCode).toBe(201);
      expect(second.json().id).not.toBe(first.json().id);
    } finally {
      await server.close();
    }
  }, 20_000);

  it("rejects an unknown workspace with a key before starting a runtime", async () => {
    const server = app();
    try {
      const response = await create(server, {
        cwd: join(tmpdir(), "pi-science-unregistered-workspace"),
        idempotencyKey: "unknown-workspace-key",
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ ok: false, code: "workspace_invalid" });
    } finally {
      await server.close();
    }
  });
});
