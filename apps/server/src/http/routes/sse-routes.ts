import { workspaceErrorHandler } from "../error-handler.js";
import { queryString } from "../request-input.js";
import { hasLiveSession } from "../session-context.js";
import { requireWorkspace } from "../workspace-context.js";
import { BoundedSseStream } from "../sse-stream.js";
export { SseBackpressureBuffer } from "../sse-stream.js";
import type { FastifyInstance } from "fastify";
import type { ConversationEventHub } from "../../runtime/events/conversation-event-hub.js";
import type { SseEventRecord } from "../../runtime/events/event-store.js";
import type { NodeSessionService } from "../../runtime/node/node-session-service.js";

export function resolveLastEventId(headerValue: unknown, queryValue: unknown): string | undefined {
  const headerCursor =
    typeof headerValue === "string" && headerValue.length > 0 ? headerValue : undefined;
  const queryCursor =
    typeof queryValue === "string" && queryValue.length > 0 ? queryValue : undefined;
  return headerCursor || queryCursor;
}

export function registerSseRoutes(
  app: FastifyInstance,
  nodeSessionService: NodeSessionService,
  conversationEventHub: ConversationEventHub,
): void {
  void app.register(async (scope) => {
    scope.setErrorHandler(workspaceErrorHandler);
    registerRoutes(scope, nodeSessionService, conversationEventHub);
  });
}

function registerRoutes(
  app: FastifyInstance,
  nodeSessionService: NodeSessionService,
  conversationEventHub: ConversationEventHub,
): void {
  // The runtime can be live before the transcript has flushed. The service's
  // persisted lookup keeps its own workspace validation and failure semantics.
  const sessionExists = async (cwd: string, id: string) =>
    (await nodeSessionService.exists(id, cwd)) || hasLiveSession(nodeSessionService, cwd, id);

  app.get<{ Params: { session_id: string } }>(
    "/api/sessions/:session_id/events/cursor",
    async (request, reply) => {
      const cwd = await requireWorkspace(queryString(request.query, "cwd", "."));
      const sessionId = request.params.session_id;
      if (!(await sessionExists(cwd, sessionId)))
        return reply.code(404).send({ error: "session not found in this workspace" });
      return { resumeCursor: await conversationEventHub.latestCursor(cwd, sessionId) };
    },
  );

  app.get<{ Params: { session_id: string } }>(
    "/api/sessions/:session_id/events",
    async (request, reply) => {
      const query = request.query as { lastEventId?: unknown };
      const cwd = await requireWorkspace(queryString(request.query, "cwd", "."));

      const sessionId = request.params.session_id;
      if (!(await sessionExists(cwd, sessionId))) {
        return reply.type("text/event-stream").send(
          serializeSseEvent({
            event: "error",
            id: null,
            data: JSON.stringify({
              type: "error",
              sessionId,
              message: "session not found in this workspace",
              code: "not_found",
              terminal: true,
            }),
            created_at: new Date().toISOString(),
          }),
        );
      }

      const lastEventId = resolveLastEventId(
        request.headers["last-event-id"]?.toString(),
        query.lastEventId,
      );
      const stream = new BoundedSseStream(undefined, undefined, true);
      const subscriptionAbort = new AbortController();
      let closed = false;
      let unsubscribe: (() => void) | null = null;
      let heartbeat: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        subscriptionAbort.abort();
        unsubscribe?.();
        stream.destroy();
      };
      stream.once("close", cleanup);
      const enqueue = (text: string) => stream.enqueue(text);
      heartbeat = setInterval(() => {
        if (stream.pendingItems < 100) enqueue("event: stream.heartbeat\ndata: {}\n\n");
      }, 15_000);
      request.raw.once("close", cleanup);
      // Attach the consumer before replay, otherwise a healthy client cannot
      // drain any history until subscribe() has filled the transport buffer.
      enqueue(": connected\n\n");
      reply.header("cache-control", "no-cache");
      reply.header("x-accel-buffering", "no");
      reply.header("x-pi-science-sse", "node-native");
      reply.type("text/event-stream").send(stream);
      try {
        unsubscribe = await conversationEventHub.subscribe(
          cwd,
          sessionId,
          lastEventId,
          (record) => enqueue(serializeSseEvent(record)),
          Boolean(lastEventId),
          {
            signal: subscriptionAbort.signal,
            onAbandon: cleanup,
            beforeReplayRecord: () => stream.waitForReplayCapacity(),
          },
        );
        if (closed) unsubscribe();
      } catch (error) {
        request.log.error({ err: error }, "SSE subscription failed");
        cleanup();
      }
      return reply;
    },
  );
}

function serializeSseEvent(event: SseEventRecord): string {
  const lines: string[] = [];
  if (event.id) lines.push(`id: ${event.id}`);
  if (event.event) lines.push(`event: ${event.event}`);
  for (const line of event.data.split("\n")) lines.push(`data: ${line}`);
  return `${lines.join("\n")}\n\n`;
}
