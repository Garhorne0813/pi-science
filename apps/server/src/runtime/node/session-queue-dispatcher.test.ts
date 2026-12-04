import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import { SteerRequestLedger } from "./steer-request-ledger.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionQueueRepository } from "../../modules/session/session-queue-repository.js";
import {
  SessionQueueDispatcher,
  type QueueDispatchSessions,
  type QueueSessionFacts,
} from "./session-queue-dispatcher.js";

const cleanup: string[] = [];
const original = process.env.PI_SCIENCE_HOME;
const sessionId = "session-a";
const first = "8fd824aa-51d3-4f63-839c-09e021b7970b";
let cwd: string;
let store: InMemorySqliteStateStore;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-queue-dispatch-"));
  cleanup.push(root);
  process.env.PI_SCIENCE_HOME = join(root, "data");
  cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  store = new InMemorySqliteStateStore();
  await store.start();
});

afterEach(async () => {
  await store.close();
  if (original === undefined) delete process.env.PI_SCIENCE_HOME;
  else process.env.PI_SCIENCE_HOME = original;
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function sessions(
  facts: QueueSessionFacts,
  commandResult: { success: boolean; code?: string; data?: unknown } = { success: true },
) {
  const command = vi.fn(async () => commandResult);
  const state = vi.fn(async () => facts);
  return { sessions: { state, command } as unknown as QueueDispatchSessions, command, state };
}

function createDispatcher(
  ...[sessions, queue, delay, log, ledger]: ConstructorParameters<typeof SessionQueueDispatcher>
) {
  return new SessionQueueDispatcher(
    sessions,
    queue,
    delay,
    log,
    ledger ?? new SteerRequestLedger(store),
  );
}

describe("SessionQueueDispatcher", () => {
  it("waits for the running turn before handing the next message to the agent", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const fake = sessions({ is_streaming: true });
    const dispatcher = createDispatcher(fake.sessions, queue, 5);
    expect(await dispatcher.tick(cwd, sessionId)).toBe("busy");
    expect(fake.command).not.toHaveBeenCalled();
    expect((await queue.read(cwd, sessionId)).entries[0]?.status).toBe("queued");
    dispatcher.stop();
  });

  it("dispatches the head of the queue once the turn settles, reusing the entry id", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const fake = sessions({ is_streaming: false, pending_message_count: 0 });
    const dispatcher = createDispatcher(fake.sessions, queue, 5);
    expect(await dispatcher.tick(cwd, sessionId)).toBe("dispatched");
    expect(fake.command).toHaveBeenCalledWith(
      sessionId,
      cwd,
      "prompt",
      {
        message: "next",
        client_message_id: first,
      },
      expect.any(AbortSignal),
    );
    expect((await queue.read(cwd, sessionId)).entries[0]?.status).toBe("dispatched");
    dispatcher.stop();
  });

  it("returns a message to the queue when the agent is still busy", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const fake = sessions({ is_streaming: false }, { success: false, code: "session_busy" });
    const dispatcher = createDispatcher(fake.sessions, queue, 5);
    expect(await dispatcher.tick(cwd, sessionId)).toBe("requeued");
    expect((await queue.read(cwd, sessionId)).entries[0]).toMatchObject({
      status: "queued",
      error_code: "session_busy",
    });
    dispatcher.stop();
  });

  it("marks a rejected dispatch as failed with its error code", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const fake = sessions({ is_streaming: false }, { success: false, code: "invalid_model" });
    const dispatcher = createDispatcher(fake.sessions, queue, 5);
    expect(await dispatcher.tick(cwd, sessionId)).toBe("failed");
    expect((await queue.read(cwd, sessionId)).entries[0]).toMatchObject({
      status: "failed",
      error_code: "invalid_model",
    });
    dispatcher.stop();
  });

  it("links a dispatched entry to the worker durable message id", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const fake = sessions(
      { is_streaming: false },
      { success: true, data: { durableMessageId: "durable-1" } },
    );
    const dispatcher = createDispatcher(fake.sessions, queue, 5);
    expect(await dispatcher.tick(cwd, sessionId)).toBe("dispatched");
    expect((await queue.read(cwd, sessionId)).entries[0]).toMatchObject({
      status: "dispatched",
      delivered_message_id: "durable-1",
    });
    dispatcher.stop();
  });

  it("retries a transient state failure and resumes delivery", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const command = vi.fn(async () => ({ success: true }));
    const state = vi
      .fn()
      .mockResolvedValueOnce({ failure: "worker offline", code: "process_exit" })
      .mockResolvedValue({ is_streaming: false });
    const dispatcher = createDispatcher({ state, command }, queue, 10);
    try {
      dispatcher.kick(cwd, sessionId, { immediate: true });
      await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(1));
      expect(state).toHaveBeenCalledTimes(2);
    } finally {
      await dispatcher.stopAndDrain();
    }
  });

  it("does not schedule after shutdown while a state query is in flight", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    let resolveState!: (state: { is_streaming: boolean }) => void;
    const state = new Promise<{ is_streaming: boolean }>((resolve) => {
      resolveState = resolve;
    });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const command = vi.fn(async () => ({ success: true }));
    const readState = vi.fn(async () => {
      signalStarted();
      return state;
    });
    const dispatcher = createDispatcher({ state: readState, command }, queue, 5);
    dispatcher.kick(cwd, sessionId, { immediate: true });
    await started;
    const closing = dispatcher.stopAndDrain();
    resolveState({ is_streaming: true });
    await closing;
    dispatcher.kick(cwd, sessionId, { immediate: true });
    expect(await dispatcher.tick(cwd, sessionId)).toBe("paused");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(readState).toHaveBeenCalledTimes(1);
    expect(command).not.toHaveBeenCalled();
  });
  it("reports an undrained command and recovers a prompt the worker accepted after shutdown", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    let finishCommand!: (result: { success: boolean }) => void;
    let signal: AbortSignal | undefined;
    const receipts = new Map<unknown, string>();
    const command = vi.fn(
      (_id, _cwd, _type, params: Record<string, unknown>, abort?: AbortSignal) => {
        signal = abort;
        return new Promise<{ success: boolean }>((resolve) => {
          finishCommand = (result) => {
            receipts.set(params.client_message_id, "accepted-after-shutdown");
            resolve(result);
          };
        });
      },
    );
    const dispatcher = createDispatcher({ state: async () => ({}), command }, queue);
    const pending = dispatcher.tick(cwd, sessionId);
    await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    expect(await dispatcher.stopAndDrain(10)).toEqual({
      drained: false,
      pending: [{ sessionId, entryId: first }],
    });
    expect(signal?.aborted).toBe(true);
    finishCommand({ success: true });
    expect(await pending).toBe("paused");
    expect((await queue.read(cwd, sessionId)).entries[0]?.status).toBe("dispatching");
    expect(await dispatcher.stopAndDrain()).toEqual({ drained: true, pending: [] });

    await store.run(
      "UPDATE session_queue_entries SET payload_json = json_set(payload_json, '$.lease_until', ?) WHERE session_id = ?",
      [Date.now() - 1, sessionId],
    );
    const replay = vi.fn(async (_id, _cwd, _type, params: Record<string, unknown>) => {
      const messageId = receipts.get(params.client_message_id);
      return messageId
        ? { success: true, data: { durableMessageId: messageId } }
        : { success: false, code: "unexpected_new_delivery_id" };
    });
    const restarted = createDispatcher(
      { state: async () => ({}), command: replay },
      new SessionQueueRepository(store),
    );
    try {
      expect(await restarted.tick(cwd, sessionId)).toBe("dispatched");
      expect(replay).toHaveBeenCalledTimes(1);
      expect((await queue.read(cwd, sessionId)).entries[0]).toMatchObject({
        status: "dispatched",
        delivered_message_id: "accepted-after-shutdown",
      });
    } finally {
      await restarted.stopAndDrain();
    }
  });

  it("keeps unknown delivery visible until the worker proves acceptance", async () => {
    const queue = new SessionQueueRepository(store);
    const steers = new SteerRequestLedger(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const claim = await steers.claim(cwd, sessionId, first, "next");
    if (!("attemptId" in claim)) throw new Error("missing claim");
    await steers.begin(cwd, sessionId, first, claim.attemptId);
    const command = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: { accepted: false } })
      .mockResolvedValue({ success: true, data: { accepted: true } });
    const dispatcher = createDispatcher(
      { state: async () => ({}), command },
      queue,
      400,
      undefined,
      steers,
    );
    try {
      expect(await dispatcher.tick(cwd, sessionId)).toBe("indeterminate");
      expect((await queue.read(cwd, sessionId)).entries[0]?.status).toBe("indeterminate");
      await dispatcher.tick(cwd, sessionId);
      expect((await queue.read(cwd, sessionId)).entries[0]?.status).toBe("dispatched");
      expect(command.mock.calls.map((call) => call[2])).toEqual([
        "delivery_status",
        "delivery_status",
      ]);
    } finally {
      await dispatcher.stopAndDrain();
    }
  });

  it("limits concurrent reconciliation and leaves cold sessions untouched", async () => {
    const queue = new SessionQueueRepository(store);
    const steers = new SteerRequestLedger(store);
    const live = ["a", "b", "c", "d", "e"];
    for (const session of [...live, "cold"]) {
      for (const id of [first, "4b126607-0f3c-499d-a1a5-c65d11a96037"]) {
        await queue.enqueue(cwd, session, { id, text: id });
        const queueClaim = await queue.claimForSteer(cwd, session, id);
        const steerClaim = await steers.claim(cwd, session, id, id);
        if (!queueClaim.ok || !("attemptId" in steerClaim)) throw new Error("missing claim");
        await steers.begin(cwd, session, id, steerClaim.attemptId);
        await queue.settle(cwd, session, id, queueClaim.entry.claim_id, {
          status: "indeterminate",
        });
      }
    }
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const command = vi.fn(async (_sessionId: string) => {
      await barrier;
      return { success: true, data: { accepted: false } };
    });
    const dispatcher = createDispatcher(
      { state: async () => ({}), hasLiveSession: (session) => session !== "cold", command },
      queue,
      400,
      undefined,
      steers,
    );
    const active = live.slice(0, 4).map((session) => dispatcher.tick(cwd, session));
    try {
      await vi.waitFor(() => expect(command).toHaveBeenCalledTimes(4));
      await dispatcher.tick(cwd, "e");
      await dispatcher.tick(cwd, "cold");
      expect(command).toHaveBeenCalledTimes(4);
      release();
      await Promise.all(active);
      await dispatcher.tick(cwd, "e");
      expect(command.mock.calls.map(([session]) => session).sort()).toEqual(live);
    } finally {
      release();
      await dispatcher.stopAndDrain();
    }
  });

  it.each([false, true])(
    "keeps an immediate kick after an old snapshot (paused=%s)",
    async (paused) => {
      const queue = new SessionQueueRepository(store);
      const read = queue.read.bind(queue);
      let release!: () => void;
      let entered!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      vi.spyOn(queue, "read").mockImplementationOnce(async (...args) => {
        const snapshot = await read(...args);
        entered();
        await barrier;
        return { ...snapshot, paused };
      });
      const fake = sessions({});
      const dispatcher = createDispatcher(fake.sessions, queue, 10);
      try {
        const firstTick = dispatcher.tick(cwd, sessionId);
        await started;
        await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
        if (paused) await queue.resume(cwd, sessionId);
        dispatcher.kick(cwd, sessionId, { immediate: true });
        release();
        expect(await firstTick).toBe(paused ? "paused" : "empty");
        await vi.waitFor(() => expect(fake.command).toHaveBeenCalledTimes(1));
      } finally {
        await dispatcher.stopAndDrain();
      }
    },
  );

  it("pins a prompt after an ACK loss so a manual steer cannot send it a second way", async () => {
    const queue = new SessionQueueRepository(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const command = vi
      .fn()
      .mockResolvedValueOnce({ success: false, code: "timeout" })
      .mockResolvedValue({ success: true, data: { durableMessageId: "worker-receipt" } });
    const dispatcher = createDispatcher({ state: async () => ({}), command }, queue);
    try {
      expect(await dispatcher.tick(cwd, sessionId)).toBe("requeued");
      expect(await queue.claimForSteer(cwd, sessionId, first)).toEqual({
        ok: false,
        code: "prompt_delivery_pending",
      });
      expect(await queue.edit(cwd, sessionId, first, "changed")).toEqual({
        ok: false,
        code: "not_editable",
      });
      expect(await dispatcher.tick(cwd, sessionId)).toBe("dispatched");
      expect(command.mock.calls.map((call) => [call[2], call[3].client_message_id])).toEqual([
        ["prompt", first],
        ["prompt", first],
      ]);
    } finally {
      await dispatcher.stopAndDrain();
    }
  });

  it.each(["invalid_model", "timeout"])(
    "unblocks the queue when a timed-out Prompt then returns %s",
    async (code) => {
      const queue = new SessionQueueRepository(store);
      await queue.enqueue(cwd, sessionId, { id: first, text: "first" });
      const next = "4b126607-0f3c-499d-a1a5-c65d11a96037";
      await queue.enqueue(cwd, sessionId, { id: next, text: "next" });
      const command = vi
        .fn()
        .mockResolvedValueOnce({ success: false, code: "timeout" })
        .mockResolvedValueOnce({ success: false, code })
        .mockResolvedValue({ success: true });
      const dispatcher = createDispatcher({ state: async () => ({}), command }, queue);
      try {
        expect(await dispatcher.tick(cwd, sessionId)).toBe("requeued");
        expect(await dispatcher.tick(cwd, sessionId)).toBe("indeterminate");
        expect(await dispatcher.tick(cwd, sessionId)).toBe("dispatched");
        expect((await queue.read(cwd, sessionId)).entries).toMatchObject([
          {
            id: first,
            status: "indeterminate",
            delivery_mode: "prompt",
            error_code: code,
          },
          { id: next, status: "dispatched" },
        ]);
        expect(command.mock.calls.map((call) => call[3].client_message_id)).toEqual([
          first,
          first,
          next,
        ]);
      } finally {
        await dispatcher.stopAndDrain();
      }
    },
  );

  it("lets an earlier dispatch replace a long reconciliation wakeup", async () => {
    const dispatcher = createDispatcher(
      {
        state: async () => ({}),
        command: async () => ({ success: true }),
      },
      new SessionQueueRepository(store),
    );
    const tick = vi.spyOn(dispatcher, "tick").mockResolvedValue("empty");
    vi.useFakeTimers();
    try {
      dispatcher.kick(cwd, sessionId, { delay: 60_000 });
      dispatcher.kick(cwd, sessionId);
      dispatcher.kick(cwd, sessionId, { delay: 50_000 });
      await vi.advanceTimersByTimeAsync(399);
      expect(tick).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(tick).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tick).toHaveBeenCalledTimes(1);
    } finally {
      dispatcher.stop();
      vi.useRealTimers();
    }
  });

  it.each(["state", "command"] as const)(
    "bounds recovery after a timeout when %s stays unavailable",
    async (failure) => {
      const queue = new SessionQueueRepository(store);
      const next = "4b126607-0f3c-499d-a1a5-c65d11a96037";
      await queue.enqueue(cwd, sessionId, { id: first, text: "first" });
      await queue.enqueue(cwd, sessionId, { id: next, text: "next" });
      const state = vi.fn<QueueDispatchSessions["state"]>().mockResolvedValue({});
      const command = vi
        .fn<QueueDispatchSessions["command"]>()
        .mockResolvedValueOnce({ success: false, code: "timeout" })
        .mockResolvedValue({ success: false, code: "worker_unavailable" });
      const initial = createDispatcher({ state, command }, queue);
      try {
        expect(await initial.tick(cwd, sessionId)).toBe("requeued");
        if (failure === "state")
          state.mockResolvedValue({ failure: "offline", code: "worker_unavailable" });
        expect(await initial.tick(cwd, sessionId)).toBe("requeued");
      } finally {
        await initial.stopAndDrain();
      }
      const restarted = createDispatcher({ state, command }, new SessionQueueRepository(store));
      try {
        expect(await restarted.tick(cwd, sessionId)).toBe("requeued");
        expect(await restarted.tick(cwd, sessionId)).toBe("indeterminate");
        expect((await queue.read(cwd, sessionId)).entries[0]).toMatchObject({
          status: "indeterminate",
          delivery_mode: "prompt",
          unconfirmed_retries: 3,
        });
        state.mockResolvedValue({});
        command.mockResolvedValue({ success: true });
        expect(await restarted.tick(cwd, sessionId)).toBe("dispatched");
        expect((await queue.read(cwd, sessionId)).entries[1]).toMatchObject({
          id: next,
          status: "dispatched",
        });
        expect((await queue.cancel(cwd, sessionId, first)).ok).toBe(true);
      } finally {
        await restarted.stopAndDrain();
      }
    },
  );

  it("reaches unresolved entries beyond the first sixteen", async () => {
    const queue = new SessionQueueRepository(store);
    const steers = new SteerRequestLedger(store);
    const ids = Array.from({ length: 18 }, (_, index) => `message-${index}`);
    for (const id of ids) {
      await queue.enqueue(cwd, sessionId, { id, text: id });
      const queueClaim = await queue.claimForSteer(cwd, sessionId, id);
      const steerClaim = await steers.claim(cwd, sessionId, id, id);
      if (!queueClaim.ok || !("attemptId" in steerClaim)) throw new Error("missing claim");
      await steers.begin(cwd, sessionId, id, steerClaim.attemptId);
      await queue.settle(cwd, sessionId, id, queueClaim.entry.claim_id, {
        status: "indeterminate",
      });
    }
    const command = vi.fn(async (_id, _cwd, _type, params: Record<string, unknown>) => ({
      success: true,
      data: { accepted: params.client_message_id === ids.at(-1) },
    }));
    const dispatcher = createDispatcher(
      { state: async () => ({}), command },
      queue,
      400,
      undefined,
      steers,
    );
    try {
      for (const _id of ids) await dispatcher.tick(cwd, sessionId);
      expect(command.mock.calls.map((call) => call[3].client_message_id)).toEqual(ids);
      expect((await queue.read(cwd, sessionId)).entries.at(-1)?.status).toBe("dispatched");
    } finally {
      await dispatcher.stopAndDrain();
    }
  });

  it("fails a cross-ledger payload conflict without dispatching", async () => {
    const queue = new SessionQueueRepository(store);
    const steers = new SteerRequestLedger(store);
    await queue.enqueue(cwd, sessionId, { id: first, text: "next" });
    const claim = await steers.claim(cwd, sessionId, first, "different");
    if (!("attemptId" in claim)) throw new Error("missing claim");
    await steers.begin(cwd, sessionId, first, claim.attemptId);
    await steers.settle(cwd, sessionId, first, claim.attemptId, "accepted");
    const fake = sessions({});
    const dispatcher = createDispatcher(fake.sessions, queue, 400, undefined, steers);
    try {
      expect(await dispatcher.tick(cwd, sessionId)).toBe("failed");
      expect((await queue.read(cwd, sessionId)).entries[0]).toMatchObject({
        status: "failed",
        error_code: "client_message_id_conflict",
      });
      expect(fake.command).not.toHaveBeenCalled();
    } finally {
      await dispatcher.stopAndDrain();
    }
  });
});
