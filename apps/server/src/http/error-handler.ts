import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ApplicationError } from "../modules/application-error.js";
import { applicationErrorStatus } from "./application-error.js";

type HttpErrorHandler = (
  this: FastifyInstance,
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
) => unknown;

export const defaultErrorHandler: HttpErrorHandler = function (error, request, reply) {
  const statusCode =
    error instanceof ApplicationError
      ? applicationErrorStatus(error)
      : error.code === "FST_ERR_CTP_BODY_TOO_LARGE"
        ? 413
        : (error.statusCode ?? 500);
  this.log.error({ err: error, requestId: request.id, path: request.url }, "request failed");
  return reply.code(statusCode).send({
    error:
      statusCode === 413
        ? "request body too large"
        : statusCode === 429
          ? "rate limit exceeded"
          : statusCode < 500
            ? error.message
            : "internal server error",
    request_id: request.id,
  });
};

export function sendMcpError(reply: FastifyReply, error: ApplicationError) {
  if (
    error.kind === "invalid_input" &&
    error.code === "invalid_request" &&
    error.details &&
    "issues" in Object(error.details)
  ) {
    const { issues } = error.details as { issues: unknown };
    return reply.code(400).send({ error: error.message, code: error.code, issues });
  }
  return reply
    .code(applicationErrorStatus(error))
    .send({ error: error.message, code: error.code, details: error.details });
}

export const workspaceErrorHandler: HttpErrorHandler = (error, _request, reply) => {
  if (
    error instanceof ApplicationError &&
    error.kind === "forbidden" &&
    error.code === "workspace_invalid"
  )
    return reply.code(applicationErrorStatus(error)).send({ error: error.message });
  throw error;
};
