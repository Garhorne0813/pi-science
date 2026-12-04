import { ApplicationError } from "../modules/application-error.js";
import { requireWorkspace } from "./workspace-context.js";
import type { FastifyReply } from "fastify";
import {
  withWorkspaceAdmission,
  WorkspaceLifecycleBusyError,
} from "../runtime/workspace/workspace-lifecycle.js";
import { queryString } from "./request-input.js";
import type { AgentSessionRepository } from "../runtime/agent/agent-session-repository.js";
import type { NodeSessionService } from "../runtime/node/node-session-service.js";

export async function hasLiveSession(
  sessions: Pick<NodeSessionService, "liveSessions">,
  workspace: string,
  sessionId: string,
): Promise<boolean> {
  return (await sessions.liveSessions(workspace)).some((session) => session.id === sessionId);
}

export async function hasKnownSession(
  repository: Pick<AgentSessionRepository, "findSession">,
  sessions: Pick<NodeSessionService, "liveSessions">,
  workspace: string,
  sessionId: string,
): Promise<boolean> {
  return (
    (await repository.findSession(workspace, sessionId)) !== null ||
    hasLiveSession(sessions, workspace, sessionId)
  );
}

export async function withSessionWorkspaceAdmission<T>(
  request: { query: unknown },
  reply: FastifyReply,
  operation: () => Promise<T>,
): Promise<T | FastifyReply> {
  try {
    return await withWorkspaceAdmission(queryString(request.query, "cwd", "."), operation);
  } catch (error) {
    if (error instanceof WorkspaceLifecycleBusyError)
      return reply.code(409).send({ ok: false, code: "busy", error: error.message });
    throw error;
  }
}

export async function sessionWorkspace(
  cwd: string,
  reply: FastifyReply,
): Promise<string | undefined> {
  try {
    return await requireWorkspace(cwd);
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    reply.code(403).send({ ok: false, code: error.code, error: error.message });
    return undefined;
  }
}
