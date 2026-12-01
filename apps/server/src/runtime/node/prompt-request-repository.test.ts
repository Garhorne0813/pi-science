import { createHash } from "node:crypto";
import { writeSessionFixture } from "../../support/session-test-fixture.js";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PromptRequestRepository,
  isPromptDeliveryIndeterminate,
} from "./prompt-request-repository.js";
import { appendJsonLine, workspaceFile } from "../../storage/persistence.js";
import { AgentSessionRepository } from "../agent/agent-session-repository.js";

const cleanup: string[] = [];
const sessionId = "session-a";
const clientMessageId = "8fd824aa-51d3-4f63-839c-09e021b7970b";
const secondClientMessageId = "91d824aa-51d3-4f63-839c-09e021b7970b";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function makeWorkspace(): Promise<string> {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-prompt-request-")));
  cleanup.push(cwd);
  await writeSessionFixture(cwd, sessionId, []);
  return cwd;
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("PromptRequestRepository", () => {
  it("reconciles this ID's durable message before retrying a rejected request", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");
    await repository.prepare(cwd, sessionId, clientMessageId, "hello");
    await repository.update(cwd, sessionId, clientMessageId, "rejected", {
      error_code: "agent_runtime_error",
    });
    await writeSessionFixture(cwd, sessionId, [
      {
        id: "accepted-before-timeout",
        message: {
          role: "user",
          client_message_id: clientMessageId,
          prompt_content_sha256: digest("hello"),
          content: [{ type: "text", text: "hello" }],
        },
      },
    ]);
    expect(await repository.prepare(cwd, sessionId, clientMessageId, "hello")).toMatchObject({
      dispatch: false,
      status: { status: "persisted", durable_message_id: "accepted-before-timeout" },
    });
  });

  it("does not redispatch legacy ambiguous rejections when no message has arrived yet", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");
    await repository.prepare(cwd, sessionId, clientMessageId, "hello");
    await repository.update(cwd, sessionId, clientMessageId, "rejected", {
      error_code: "agent_runtime_error",
    });
    const restarted = new PromptRequestRepository(new AgentSessionRepository(), "server-2");
    expect(await restarted.prepare(cwd, sessionId, clientMessageId, "hello")).toMatchObject({
      dispatch: false,
      status: { status: "indeterminate" },
    });
    await writeSessionFixture(cwd, sessionId, [
      {
        id: "delayed-admission",
        message: {
          role: "user",
          client_message_id: clientMessageId,
          prompt_content_sha256: digest("hello"),
          content: [{ type: "text", text: "hello" }],
        },
      },
    ]);
    expect(await restarted.prepare(cwd, sessionId, clientMessageId, "hello")).toMatchObject({
      dispatch: false,
      status: { status: "persisted", durable_message_id: "delayed-admission" },
    });
  });

  it("allows retry after a definite rejection that never wrote a user message", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");
    await repository.prepare(cwd, sessionId, clientMessageId, "hello");
    await repository.update(cwd, sessionId, clientMessageId, "rejected", { error_code: "busy" });
    expect(await repository.prepare(cwd, sessionId, clientMessageId, "hello")).toMatchObject({
      dispatch: true,
    });
  });

  it("lets the same ID retry after a capacity rejection, because nothing was dispatched", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");
    await repository.prepare(cwd, sessionId, clientMessageId, "hello");
    await repository.update(cwd, sessionId, clientMessageId, "rejected", {
      error_code: "runtime_capacity_exceeded",
    });
    expect(isPromptDeliveryIndeterminate("runtime_capacity_exceeded")).toBe(false);
    expect(await repository.prepare(cwd, sessionId, clientMessageId, "hello")).toMatchObject({
      dispatch: true,
    });
  });
  it("persists intent metadata, deduplicates the same request, and conflicts on changed content", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");

    await expect(
      repository.prepare(cwd, sessionId, clientMessageId, "private prompt payload"),
    ).resolves.toMatchObject({ dispatch: true, status: { status: "pending" } });
    await expect(
      repository.prepare(cwd, sessionId, clientMessageId, "private prompt payload"),
    ).resolves.toMatchObject({ dispatch: false, status: { status: "pending" } });
    await expect(repository.prepare(cwd, sessionId, clientMessageId, "different")).resolves.toEqual(
      { conflict: true },
    );

    const ledger = await readFile(join(cwd, ".pi-science", "prompt-requests.jsonl"), "utf8");
    expect(ledger).not.toContain("private prompt payload");
  });

  it("accepts same-text sends with different IDs as independent requests", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");
    const first = await repository.prepare(cwd, sessionId, clientMessageId, "status");
    await repository.update(cwd, sessionId, clientMessageId, "accepted");
    await writeSessionFixture(cwd, sessionId, [
      {
        id: "durable-user-1",
        message: {
          role: "user",
          client_message_id: clientMessageId,
          prompt_content_sha256: digest("status"),
          content: [{ type: "text", text: "status" }],
        },
      },
    ]);
    const second = await repository.prepare(cwd, sessionId, secondClientMessageId, "status");

    expect(first).toMatchObject({ dispatch: true });
    expect(second).toMatchObject({ dispatch: true });
  });

  it("blocks a different send while an earlier association is unresolved", async () => {
    const cwd = await makeWorkspace();
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "server-1");
    await repository.prepare(cwd, sessionId, clientMessageId, "status");

    await expect(
      repository.prepare(cwd, sessionId, secondClientMessageId, "status"),
    ).resolves.toEqual({ busy: true, blocking_client_message_id: clientMessageId });
  });

  it.each(["same", "different", "missing"])(
    "reconciles cross-mode delivery with %s payload evidence",
    async (evidence) => {
      const cwd = await makeWorkspace();
      const first = new PromptRequestRepository(new AgentSessionRepository(), "before-crash");
      await first.prepare(cwd, sessionId, clientMessageId, "/skill:review");
      await writeSessionFixture(cwd, sessionId, [
        {
          id: "steer-durable",
          message: {
            role: "user",
            client_message_id: clientMessageId,
            steer_attempt_id: "worker-steer-attempt",
            ...(evidence !== "missing"
              ? {
                  prompt_content_sha256: digest(
                    evidence === "same" ? "/skill:review" : "another input",
                  ),
                }
              : {}),
            content: [{ type: "text", text: "expanded skill payload" }],
          },
        },
      ]);

      const restarted = new PromptRequestRepository(new AgentSessionRepository(), "after-crash");
      // Reconciliation during admission of a different ID follows the same rule.
      const next = await restarted.prepare(cwd, sessionId, secondClientMessageId, "status");
      const restored = await restarted.getStatus(cwd, sessionId, clientMessageId);
      const replay = await restarted.prepare(cwd, sessionId, clientMessageId, "/skill:review");
      if (evidence === "same") {
        expect(next).toMatchObject({ dispatch: true });
        expect(restored).toMatchObject({
          status: "persisted",
          durable_message_id: "steer-durable",
        });
        expect(replay).toMatchObject({ dispatch: false, status: restored });
      } else {
        expect(next).toEqual({ busy: true, blocking_client_message_id: clientMessageId });
        expect(restored).toMatchObject({
          status: "indeterminate",
          error_code: "client_message_id_conflict",
        });
        expect(restored).not.toHaveProperty("durable_message_id");
        expect(replay).toEqual({ conflict: true });
      }
    },
  );

  it("rechecks existing persisted statuses written before original hashes were verified", async () => {
    const cwd = await makeWorkspace();
    await appendJsonLine(workspaceFile(cwd, "prompt-requests.jsonl"), {
      session_id: sessionId,
      client_message_id: clientMessageId,
      content_sha256: digest("original prompt"),
      status: "persisted",
      durable_message_id: "unrelated-steer",
      server_instance_id: "before-update",
      updated_at: "2026-12-01T00:00:00.000Z",
    });
    await writeSessionFixture(cwd, sessionId, [
      {
        id: "unrelated-steer",
        message: {
          role: "user",
          client_message_id: clientMessageId,
          prompt_content_sha256: digest("unrelated steer"),
        },
      },
    ]);
    const repository = new PromptRequestRepository(new AgentSessionRepository(), "after-update");
    const restored = await repository.getStatus(cwd, sessionId, clientMessageId);
    expect(restored).toMatchObject({
      status: "indeterminate",
      error_code: "client_message_id_conflict",
    });
    expect(restored).not.toHaveProperty("durable_message_id");
    expect(await repository.prepare(cwd, sessionId, clientMessageId, "original prompt")).toEqual({
      conflict: true,
    });
  });

  it("reconciles several unresolved IDs in one evidence read", async () => {
    const cwd = await makeWorkspace();
    const sessions = new AgentSessionRepository();
    const readEvidence = vi.spyOn(sessions, "deliveryEvidence");
    const repository = new PromptRequestRepository(sessions);
    await repository.prepare(cwd, sessionId, clientMessageId, "first");
    await repository.update(cwd, sessionId, clientMessageId, "rejected");
    await repository.prepare(cwd, sessionId, secondClientMessageId, "second");
    await repository.update(cwd, sessionId, clientMessageId, "accepted");
    await writeSessionFixture(
      cwd,
      sessionId,
      [clientMessageId, secondClientMessageId].map((id, index) => ({
        id: `durable-${index}`,
        message: {
          role: "user",
          client_message_id: id,
          prompt_content_sha256: digest(index ? "second" : "first"),
        },
      })),
    );

    readEvidence.mockClear();
    expect(await repository.prepare(cwd, sessionId, "another-id", "third")).toMatchObject({
      dispatch: true,
    });
    expect(readEvidence).toHaveBeenCalledExactlyOnceWith(
      cwd,
      sessionId,
      new Set([clientMessageId, secondClientMessageId]),
    );
  });

  it("lets a different session in the workspace proceed while a transcript reader waits", async () => {
    const cwd = await makeWorkspace();
    const otherSession = "session-b";
    const sessions = new AgentSessionRepository();
    const repository = new PromptRequestRepository(sessions);
    const prepare = (session: string, id: string) =>
      repository.withSessionMutationLock(cwd, session, () =>
        repository.prepare(cwd, session, id, "status"),
      );
    await prepare(sessionId, clientMessageId);
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const reader = vi.spyOn(sessions, "deliveryEvidence").mockImplementationOnce(async () => {
      await gate;
      return new Map();
    });
    const waiting = prepare(sessionId, secondClientMessageId);
    try {
      await vi.waitFor(() => expect(reader).toHaveBeenCalledOnce());
      expect(await prepare(otherSession, clientMessageId)).toMatchObject({ dispatch: true });
    } finally {
      releaseRead();
      await waiting;
    }
    expect(await waiting).toMatchObject({ busy: true });
  });

  it("recovers the durable Pi entry ID from the message metadata after a restart", async () => {
    const cwd = await makeWorkspace();
    const first = new PromptRequestRepository(new AgentSessionRepository(), "server-before-crash");
    await first.prepare(cwd, sessionId, clientMessageId, "private prompt payload");
    await first.update(cwd, sessionId, clientMessageId, "accepted");
    await writeSessionFixture(cwd, sessionId, [
      {
        id: "durable-user-1",
        message: {
          role: "user",
          client_message_id: clientMessageId,
          prompt_content_sha256: digest("private prompt payload"),
          content: [{ type: "text", text: "expanded payload" }],
        },
      },
    ]);

    const restarted = new PromptRequestRepository(
      new AgentSessionRepository(),
      "server-after-crash",
    );
    await expect(restarted.getStatus(cwd, sessionId, clientMessageId)).resolves.toEqual({
      status: "persisted",
      client_message_id: clientMessageId,
      durable_message_id: "durable-user-1",
    });
    await expect(new AgentSessionRepository().messagesPage(cwd, sessionId)).resolves.toMatchObject({
      messages: [
        expect.objectContaining({ id: "durable-user-1", client_message_id: clientMessageId }),
      ],
    });
  });

  it("marks unresolved requests indeterminate after a server restart and never dispatches them twice", async () => {
    const cwd = await makeWorkspace();
    const first = new PromptRequestRepository(new AgentSessionRepository(), "server-before-crash");
    await first.prepare(cwd, sessionId, clientMessageId, "private prompt payload");
    await first.update(cwd, sessionId, clientMessageId, "accepted");

    const restarted = new PromptRequestRepository(
      new AgentSessionRepository(),
      "server-after-crash",
    );
    await expect(restarted.getStatus(cwd, sessionId, clientMessageId)).resolves.toMatchObject({
      status: "indeterminate",
      client_message_id: clientMessageId,
    });
    await expect(
      restarted.prepare(cwd, sessionId, clientMessageId, "private prompt payload"),
    ).resolves.toMatchObject({ dispatch: false, status: { status: "indeterminate" } });
  });
});
