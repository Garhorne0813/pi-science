import type { ApiErrorResponse } from "@pi-science/contracts";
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

export function simpleError(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ error: message });
}

export function sendJobError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  fields?: string[],
) {
  const body: ApiErrorResponse = {
    error: { code, message, ...(fields ? { fields } : {}) },
    request_id: request.id,
  };
  return reply.code(status).send(body);
}

export const jobErrorHandler: HttpErrorHandler = (error, request, reply) => {
  if (
    error instanceof ApplicationError &&
    ((error.code === "workspace_invalid" && error.kind === "forbidden") ||
      (error.code === "invalid_request" &&
        error.kind === "invalid_input" &&
        error.details &&
        "fields" in Object(error.details)))
  ) {
    const fields = (error.details as { fields?: string[] } | undefined)?.fields;
    return sendJobError(
      request,
      reply,
      applicationErrorStatus(error),
      error.code,
      error.message,
      fields,
    );
  }
  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  request.log.error({ err: error }, "Job request failed");
  return sendJobError(
    request,
    reply,
    status,
    status >= 500 ? "internal_error" : status === 429 ? "rate_limited" : "invalid_request",
    status >= 500 ? "internal server error" : error.message,
  );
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
    return simpleError(reply, applicationErrorStatus(error), error.message);
  throw error;
};
