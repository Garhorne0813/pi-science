import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { isPromptDeliveryIndeterminate } from "../../runtime/node/prompt-request-repository.js";
import { SessionQueueDispatcher } from "../../runtime/node/session-queue-dispatcher.js";
import { SessionQueueRepository } from "../../modules/session/session-queue-repository.js";
import { SteerRequestLedger } from "../../runtime/node/steer-request-ledger.js";
import type { NodeSessionService } from "../../runtime/node/node-session-service.js";
import type { AgentSessionRepository } from "../../runtime/agent/agent-session-repository.js";
import { validateWorkspaceCwd } from "../../security/workspace-security.js";
import {
  withWorkspaceAdmission,
  WorkspaceLifecycleBusyError,
} from "../../runtime/workspace/workspace-lifecycle.js";
import { sessionRuntimeStatus } from "../session-runtime-status.js";

const CLIENT_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_MESSAGE_LENGTH = 200_000;

function rawCwd(request: { query: unknown }): string {
  const value = (request.query as { cwd?: unknown }).cwd;
  return typeof value === "string" && value ? value : ".";
}

function messageText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= MAX_MESSAGE_LENGTH ? text : null;
}

async function withWorkspace<T>(
  request: { query: unknown },
  reply: FastifyReply,
  operation: () => Promise<T>,
): Promise<T | FastifyReply> {
  try {
    return await withWorkspaceAdmission(rawCwd(request), operation);
  } catch (error) {
    if (error instanceof WorkspaceLifecycleBusyError)
      return reply.code(409).send({ ok: false, code: "busy", error: error.message });
    throw error;
  }
}

/** Steer and follow-up queue endpoints. Both are running-turn actions, so they
 *  reuse the session's workspace admission and approval barrier instead of
 *  introducing a second execution path. */
export function registerSessionMessageRoutes(
  app: FastifyInstance,
  nodeSessionService: NodeSessionService,
  sessionRepository: AgentSessionRepository,
  deps: {
    queue?: SessionQueueRepository;
    steers?: SteerRequestLedger;
    dispatcher?: SessionQueueDispatcher;
    knownWorkspaces?: () => Promise<string[]>;
  } = {},
): void {
  const queue = deps.queue ?? new SessionQueueRepository();
  const steers = deps.steers ?? new SteerRequestLedger();
  const dispatcher =
    deps.dispatcher ??
    new SessionQueueDispatcher(
      {
        async state(sessionId, cwd, signal) {
          const state = await nodeSessionService.state(sessionId, cwd, signal);
          return "error" in state ? { failure: state.error, code: state.code } : state;
        },
        hasLiveSession(sessionId, cwd) {
          return nodeSessionService.liveSessions(cwd).some((session) => session.id === sessionId);
        },
        command(sessionId, cwd, type, params, signal) {
          return type === "delivery_status"
            ? nodeSessionService.checkLiveDelivery(sessionId, cwd, params, signal)
            : nodeSessionService.command(sessionId, cwd, type, params, signal);
        },
      },
      queue,
      undefined,
      (fields, message) => app.log.warn(fields, message),
      steers,
    );
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    const result = await dispatcher.stopAndDrain();
    if (!result.drained) app.log.warn({ pending: result.pending }, "Queue drain deadline exceeded");
  });
  if (deps.knownWorkspaces) {
    const knownWorkspaces = deps.knownWorkspaces;
    app.addHook("onReady", async () => {
      const workspaces = await knownWorkspaces().catch((error: unknown) => {
        app.log.warn(
          { code: (error as NodeJS.ErrnoException)?.code },
          "Queue workspace discovery failed",
        );
        return [];
      });
      for (const cwd of workspaces) {
        if (closing) break;
        try {
          for (const sessionId of await queue.pendingSessions(cwd)) dispatcher.kick(cwd, sessionId);
        } catch (error) {
          app.log.warn(
            { cwd, code: (error as NodeJS.ErrnoException).code },
            "Queue reconciliation failed",
          );
        }
      }
    });
  }

  const knownSession = async (workspace: string, sessionId: string) =>
    (await sessionRepository.findPath(workspace, sessionId)) !== null ||
    nodeSessionService.liveSessions(workspace).some((session) => session.id === sessionId);

  app.get<{ Params: { session_id: string; client_message_id: string } }>(
    "/api/sessions/:session_id/steer/:client_message_id",
    async (request, reply) => {
      const workspace = await validateWorkspaceCwd(rawCwd(request));
      const { session_id, client_message_id } = request.params;
      if (!(await knownSession(workspace, session_id))) return reply.code(404).send({ ok: false });
      if (!CLIENT_MESSAGE_ID.test(client_message_id)) return reply.code(400).send({ ok: false });
      const receipt = await steers.status(workspace, session_id, client_message_id);
      if (!receipt) return reply.code(404).send({ ok: false });
      const resolved = await steers.reconcile(
        workspace,
        session_id,
        client_message_id,
        receipt,
        () =>
          nodeSessionService.command(session_id, workspace, "delivery_status", {
            mode: "steer",
            client_message_id,
            delivery_attempt_id: receipt.attemptId,
          }),
      );
      if (resolved.status === "accepted") {
        const snapshot = await queue.read(workspace, session_id);
        const entry = snapshot.entries.find(
          (item) =>
            (item.delivery_id ?? item.id) === client_message_id && item.status === "indeterminate",
        );
        if (entry) {
          const proof = await steers.lookup(workspace, session_id, client_message_id, entry.text);
          if (proof && !("conflict" in proof) && proof.status === "accepted") {
            await queue.confirmDelivery(workspace, session_id, entry);
          }
        }
      }
      return {
        ok: true,
        client_message_id,
        status: resolved.status,
        error_code: resolved.error_code,
      };
    },
  );

  app.get<{ Params: { session_id: string; entry_id: string } }>(
    "/api/sessions/:session_id/queue/:entry_id/delivery",
    async (request, reply) => {
      const workspace = await validateWorkspaceCwd(rawCwd(request));
      const { session_id: sessionId, entry_id: entryId } = request.params;
      if (!(await knownSession(workspace, sessionId))) return reply.code(404).send({ ok: false });
      const snapshot = await queue.read(workspace, sessionId);
      const entry = snapshot.entries.find((item) => item.id === entryId);
      if (!entry) return reply.code(404).send({ ok: false });
      if (entry.status !== "indeterminate")
        return { ok: true, accepted: entry.status === "dispatched" };
      const deliveryId = entry.delivery_id ?? entry.id;
      if (entry.delivery_mode === "prompt") {
        const result = await nodeSessionService
          .command(sessionId, workspace, "delivery_status", {
            mode: "prompt",
            client_message_id: deliveryId,
            content_sha256: createHash("sha256").update(entry.text).digest("hex"),
          })
          .catch(() => null);
        const proof = result?.success
          ? (result.data as { accepted?: boolean; durableMessageId?: string })
          : undefined;
        if (proof?.accepted === true) {
          await queue.confirmDelivery(workspace, sessionId, entry, {
            durableMessageId: proof.durableMessageId,
          });
          return { ok: true, accepted: true };
        }
      } else {
        const receipt = await steers.lookup(workspace, sessionId, deliveryId, entry.text);
        if (receipt && !("conflict" in receipt)) {
          const resolved = await steers.reconcile(workspace, sessionId, deliveryId, receipt, () =>
            nodeSessionService.command(sessionId, workspace, "delivery_status", {
              mode: "steer",
              client_message_id: deliveryId,
              delivery_attempt_id: receipt.attemptId,
            }),
          );
          if (resolved.status === "accepted") {
            await queue.confirmDelivery(workspace, sessionId, entry);
            return { ok: true, accepted: true };
          }
        }
      }
      return { ok: true, accepted: false };
    },
  );

  app.post<{ Params: { session_id: string } }>(
    "/api/sessions/:session_id/steer",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        const body = (request.body ?? {}) as { message?: unknown; client_message_id?: unknown };
        const message = body.message;
        if (typeof message !== "string" || !messageText(message))
          return reply
            .code(400)
            .send({ ok: false, code: "invalid_request", error: "message is required" });
        const clientMessageId = body.client_message_id;
        if (typeof clientMessageId !== "string" || !CLIENT_MESSAGE_ID.test(clientMessageId)) {
          return reply.code(400).send({
            ok: false,
            code: "invalid_request",
            error: "client_message_id must be a UUID v4",
          });
        }
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const sessionId = request.params.session_id;
        if (!(await knownSession(workspace, sessionId))) {
          return reply
            .code(404)
            .send({ ok: false, code: "not_found", error: "session not found in this workspace" });
        }

        const claim = await steers.claim(workspace, sessionId, clientMessageId, message);
        if ("conflict" in claim) {
          return reply.code(409).send({
            ok: false,
            code: "client_message_id_conflict",
            error: "client_message_id was already used with different content",
          });
        }
        if (!claim.dispatch) {
          const status = claim.status === "rejected" ? 409 : 202;
          return reply.code(status).send({
            ok: claim.status !== "rejected",
            status: claim.status,
            client_message_id: clientMessageId,
            ...(claim.error_code ? { error_code: claim.error_code } : {}),
          });
        }

        // A steer belongs to a running turn. Saying so is honest: the alternative
        // is silently turning the user's choice into a normal prompt.
        const state = await nodeSessionService.state(sessionId, workspace).catch(() => ({
          error: "Session state is temporarily unavailable",
          code: "state_failed",
        }));
        if ("error" in state) {
          await steers.release(workspace, sessionId, clientMessageId, claim.attemptId);
          return reply.code(sessionRuntimeStatus(state.code)).send({
            ok: false,
            code: state.code,
            error: state.error,
            status: "rejected",
            client_message_id: clientMessageId,
          });
        }
        if (!state.is_streaming && state.pending_message_count === 0) {
          await steers.release(workspace, sessionId, clientMessageId, claim.attemptId);
          return reply.code(409).send({
            ok: false,
            code: "not_running",
            error: "the session is not running; queue the message or send it as a prompt",
            status: "rejected",
            client_message_id: clientMessageId,
          });
        }

        if (!(await steers.begin(workspace, sessionId, clientMessageId, claim.attemptId))) {
          return reply
            .code(202)
            .send({ ok: true, status: "pending", client_message_id: clientMessageId });
        }

        const result = await nodeSessionService
          .command(sessionId, workspace, "steer", {
            message,
            client_message_id: clientMessageId,
            delivery_attempt_id: claim.attemptId,
          })
          .catch(() => ({
            success: false,
            code: "runtime_command_failed",
          }));
        if (result.success) {
          await steers.settle(workspace, sessionId, clientMessageId, claim.attemptId, "accepted");
          return reply
            .code(202)
            .send({ ok: true, status: "accepted", client_message_id: clientMessageId });
        }
        const code = typeof result.code === "string" && result.code ? result.code : "steer_failed";
        const status = isPromptDeliveryIndeterminate(code)
          ? ("indeterminate" as const)
          : ("rejected" as const);
        await steers.settle(workspace, sessionId, clientMessageId, claim.attemptId, status, code);
        return reply
          .code(status === "indeterminate" ? 202 : sessionRuntimeStatus(result.code))
          .send({
            ...result,
            ok: status === "indeterminate",
            status,
            client_message_id: clientMessageId,
            error_code: code,
          });
      });
    },
  );

  app.get<{ Params: { session_id: string } }>(
    "/api/sessions/:session_id/queue",
    async (request, reply) => {
      const workspace = await validateWorkspaceCwd(rawCwd(request));
      const sessionId = request.params.session_id;
      if (!(await knownSession(workspace, sessionId)))
        return reply
          .code(404)
          .send({ ok: false, code: "not_found", error: "session not found in this workspace" });
      const snapshot = await queue.read(workspace, sessionId);
      // A refresh (or a restart) is a recovery point: drain whatever is pending.
      if (
        snapshot.entries.some(
          (entry) =>
            (entry.status === "indeterminate" && !entry.dismissed_at) ||
            (!snapshot.paused && (entry.status === "queued" || entry.status === "dispatching")),
        )
      )
        dispatcher.kick(workspace, sessionId, { immediate: true });
      return { ok: true, queue: snapshot };
    },
  );

  app.post<{ Params: { session_id: string } }>(
    "/api/sessions/:session_id/queue",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        const body = (request.body ?? {}) as { message?: unknown; client_message_id?: unknown };
        const message = messageText(body.message);
        if (!message)
          return reply
            .code(400)
            .send({ ok: false, code: "invalid_request", error: "message is required" });
        const clientMessageId = body.client_message_id;
        if (typeof clientMessageId !== "string" || !CLIENT_MESSAGE_ID.test(clientMessageId)) {
          return reply.code(400).send({
            ok: false,
            code: "invalid_request",
            error: "client_message_id must be a UUID v4",
          });
        }
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const sessionId = request.params.session_id;
        if (!(await knownSession(workspace, sessionId))) {
          return reply
            .code(404)
            .send({ ok: false, code: "not_found", error: "session not found in this workspace" });
        }
        const enqueued = await queue.enqueue(workspace, sessionId, {
          id: clientMessageId,
          text: message,
        });
        if (!enqueued.ok) {
          return reply.code(409).send({
            ok: false,
            code: "client_message_id_conflict",
            error: "client_message_id was already used with different content",
          });
        }
        if (enqueued.entry.status === "queued" || enqueued.entry.status === "dispatching")
          dispatcher.kick(workspace, sessionId, { immediate: true });
        return reply
          .code(enqueued.created ? 201 : 200)
          .send({ ok: true, entry: enqueued.entry, created: enqueued.created });
      });
    },
  );

  app.patch<{ Params: { session_id: string; entry_id: string } }>(
    "/api/sessions/:session_id/queue/:entry_id",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        const body = (request.body ?? {}) as { message?: unknown };
        const message = messageText(body.message);
        if (!message)
          return reply
            .code(400)
            .send({ ok: false, code: "invalid_request", error: "message is required" });
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const result = await queue.edit(
          workspace,
          request.params.session_id,
          request.params.entry_id,
          message,
        );
        if (result.ok) {
          dispatcher.kick(workspace, request.params.session_id, { immediate: true });
          return { ok: true, entry: result.entry };
        }
        return reply.code(result.code === "not_found" ? 404 : 409).send({
          ok: false,
          code: result.code,
          error:
            result.code === "not_found"
              ? "queued message not found"
              : "only a queued message can be edited",
        });
      });
    },
  );

  app.delete<{ Params: { session_id: string; entry_id: string } }>(
    "/api/sessions/:session_id/queue/:entry_id",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const result = await queue.cancel(
          workspace,
          request.params.session_id,
          request.params.entry_id,
        );
        if (result.ok) return { ok: true, entry: result.entry };
        return reply.code(result.code === "not_found" ? 404 : 409).send({
          ok: false,
          code: result.code,
          error:
            result.code === "not_found"
              ? "queued message not found"
              : "a dispatched message cannot be cancelled",
        });
      });
    },
  );

  app.post<{ Params: { session_id: string; entry_id: string } }>(
    "/api/sessions/:session_id/queue/:entry_id/retry",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const sessionId = request.params.session_id;
        if (!(await knownSession(workspace, sessionId))) {
          return reply
            .code(404)
            .send({ ok: false, code: "not_found", error: "session not found in this workspace" });
        }
        const result = await queue.retry(workspace, sessionId, request.params.entry_id);
        if (result.ok) {
          dispatcher.kick(workspace, sessionId, { immediate: true });
          return { ok: true, entry: result.entry };
        }
        return reply.code(result.code === "not_found" ? 404 : 409).send({
          ok: false,
          code: result.code,
          error:
            result.code === "not_found"
              ? "queued message not found"
              : "only a failed message can be retried",
        });
      });
    },
  );

  app.post<{ Params: { session_id: string; entry_id: string } }>(
    "/api/sessions/:session_id/queue/:entry_id/dispatch",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const sessionId = request.params.session_id;
        if (!(await knownSession(workspace, sessionId))) {
          return reply
            .code(404)
            .send({ ok: false, code: "not_found", error: "session not found in this workspace" });
        }
        const claimed = await queue.claimForSteer(workspace, sessionId, request.params.entry_id);
        if (!claimed.ok) {
          return reply.code(claimed.code === "not_found" ? 404 : 409).send({
            ok: false,
            code: claimed.code,
            error:
              claimed.code === "not_found"
                ? "queued message not found"
                : claimed.code === "prompt_delivery_pending"
                  ? "The previous prompt delivery is still being recovered"
                  : "only a queued message can be dispatched",
          });
        }
        const entry = claimed.entry;
        const deliveryId = entry.delivery_id ?? entry.id;
        // Only definitive failures can return to the queue.
        const requeue = async (errorCode: string) => {
          await queue
            .settle(workspace, sessionId, entry.id, entry.claim_id, {
              status: "queued",
              error_code: errorCode,
            })
            .catch(() => null);
          dispatcher.kick(workspace, sessionId);
        };
        let receipt: Awaited<ReturnType<typeof steers.claim>> | null;
        try {
          receipt = await queue.withClaim(workspace, sessionId, entry, () =>
            steers.claim(workspace, sessionId, deliveryId, entry.text, true),
          );
        } catch (error) {
          await requeue("ledger_failed");
          return reply.code(500).send({ ok: false, code: "ledger_failed", error: String(error) });
        }
        if (!receipt) return reply.code(409).send({ ok: false, code: "stale_claim" });
        if ("conflict" in receipt) {
          await queue.settle(workspace, sessionId, entry.id, entry.claim_id, {
            status: "failed",
            error_code: "client_message_id_conflict",
          });
          return reply.code(409).send({
            ok: false,
            code: "client_message_id_conflict",
            error: "queued message id was already used with different content",
          });
        }
        if (!receipt.dispatch) {
          const settled = await queue.settle(workspace, sessionId, entry.id, entry.claim_id, {
            status:
              receipt.status === "accepted"
                ? "dispatched"
                : receipt.status === "indeterminate"
                  ? "indeterminate"
                  : "queued",
          });
          dispatcher.kick(workspace, sessionId);
          return reply
            .code(202)
            .send({ ok: true, status: receipt.status, entry: settled ?? entry });
        }

        const settleUnconfirmed = async (code: string) => {
          await steers.settle(
            workspace,
            sessionId,
            deliveryId,
            receipt.attemptId,
            "indeterminate",
            code,
          );
          const settled = await queue.settle(workspace, sessionId, entry.id, entry.claim_id, {
            status: "indeterminate",
            error_code: code,
          });
          dispatcher.kick(workspace, sessionId);
          return settled;
        };

        let state: Awaited<ReturnType<typeof nodeSessionService.state>>;
        try {
          state = await nodeSessionService.state(sessionId, workspace);
        } catch (error) {
          await steers.release(workspace, sessionId, deliveryId, receipt.attemptId);
          await requeue("state_failed");
          return reply.code(500).send({ ok: false, code: "state_failed", error: String(error) });
        }
        if ("error" in state) {
          await steers.release(workspace, sessionId, deliveryId, receipt.attemptId);
          await requeue(String(state.code ?? "state_failed"));
          return reply.code(sessionRuntimeStatus(state.code)).send({
            ok: false,
            code: state.code,
            error: state.error,
          });
        }
        if (!state.is_streaming && state.pending_message_count === 0) {
          await steers.release(workspace, sessionId, deliveryId, receipt.attemptId);
          await requeue("not_running");
          return reply.code(409).send({
            ok: false,
            code: "not_running",
            error: "the session is not running; the queued message stays queued",
          });
        }

        let result: Awaited<ReturnType<typeof nodeSessionService.command>> | null;
        try {
          result = await queue.withLease(
            workspace,
            sessionId,
            entry,
            async () => {
              const began = await queue.withClaim(workspace, sessionId, entry, () =>
                steers.begin(workspace, sessionId, deliveryId, receipt.attemptId),
              );
              if (!began) return null;
              return nodeSessionService
                .command(sessionId, workspace, "steer", {
                  message: entry.text,
                  client_message_id: deliveryId,
                  delivery_attempt_id: receipt.attemptId,
                })
                .catch(() => ({ success: false, code: "steer_unconfirmed" }));
            },
            () =>
              app.log.warn({ sessionId, entryId: entry.id }, "Queue steer lease renewal failed"),
          );
        } catch (error) {
          dispatcher.kick(workspace, sessionId);
          throw error;
        }
        if (!result) {
          dispatcher.kick(workspace, sessionId);
          return reply.code(409).send({ ok: false, status: "indeterminate", code: "stale_claim" });
        }
        if (result.success) {
          await steers.settle(workspace, sessionId, deliveryId, receipt.attemptId, "accepted");
          const settled = await queue.settle(workspace, sessionId, entry.id, entry.claim_id, {
            status: "dispatched",
          });
          return reply.code(202).send({ ok: true, status: "accepted", entry: settled ?? entry });
        }
        const code = typeof result.code === "string" && result.code ? result.code : "steer_failed";
        if (code === "steer_unconfirmed" || isPromptDeliveryIndeterminate(code)) {
          const settled = await settleUnconfirmed(code);
          return reply.code(202).send({
            ok: true,
            status: "indeterminate",
            error_code: code,
            entry: settled ?? entry,
          });
        }
        await steers.settle(workspace, sessionId, deliveryId, receipt.attemptId, "rejected", code);
        await requeue(code);
        return reply.code(sessionRuntimeStatus(result.code)).send({
          ok: false,
          ...result,
          status: "rejected",
          error_code: code,
        });
      });
    },
  );

  app.post<{ Params: { session_id: string } }>(
    "/api/sessions/:session_id/queue/resume",
    async (request, reply) => {
      return withWorkspace(request, reply, async () => {
        let workspace: string;
        try {
          workspace = await validateWorkspaceCwd(rawCwd(request));
        } catch (error) {
          return reply
            .code(403)
            .send({ ok: false, code: "workspace_invalid", error: String(error) });
        }
        const snapshot = await queue.resume(workspace, request.params.session_id);
        if (
          snapshot.entries.some((entry) =>
            ["queued", "dispatching", "indeterminate"].includes(entry.status),
          )
        )
          dispatcher.kick(workspace, request.params.session_id, { immediate: true });
        return { ok: true, queue: snapshot };
      });
    },
  );
}
