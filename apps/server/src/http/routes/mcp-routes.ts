import { ApplicationError } from "../../modules/application-error.js";
import { sendMcpError } from "../error-handler.js";
import { parseInput, queryString } from "../request-input.js";
import { mcpRuntimeConnectorSchema, mcpRuntimePolicySchema } from "../../mcp/runtime-policy.js";
import { mcpToolGrantUpdateSchema } from "@pi-science/contracts";
import type { FastifyInstance } from "fastify";
import { McpConnectorService, McpServiceError } from "../../mcp/connector-service.js";

export function registerMcpRoutes(
  app: FastifyInstance,
  service: McpConnectorService,
  managementEnabled = true,
): void {
  void app.register(async (scope) => {
    scope.setErrorHandler((error, _request, reply) => {
      if (
        error instanceof McpServiceError ||
        (error instanceof ApplicationError &&
          error.code === "invalid_request" &&
          error.kind === "invalid_input")
      )
        return sendMcpError(reply, error);
      throw error;
    });
    registerRoutes(scope, service, managementEnabled);
  });
}

function registerRoutes(
  app: FastifyInstance,
  service: McpConnectorService,
  managementEnabled: boolean,
): void {
  app.post("/api/mcp/runtime/authorize", async (request) => {
    return service.authorizeRuntimeTool(
      queryString(request.query, "cwd", "."),
      parseInput(mcpRuntimePolicySchema, request.body, "Invalid MCP request"),
    );
  });

  app.post("/api/mcp/runtime/connect", async (request) => {
    return service.authorizeRuntimeConnector(
      queryString(request.query, "cwd", "."),
      parseInput(mcpRuntimeConnectorSchema, request.body, "Invalid MCP request"),
    );
  });

  if (!managementEnabled) return;

  app.get("/api/mcp/connectors", () => service.list());

  app.post("/api/mcp/connectors", async (request, reply) => {
    return reply.code(201).send(await service.create(request.body));
  });

  app.get<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id",
    async (request) => {
      return service.get(request.params.connector_id);
    },
  );

  app.patch<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id",
    async (request) => {
      return service.update(request.params.connector_id, request.body);
    },
  );

  app.get<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id/credential",
    async (request) => {
      return service.credential(request.params.connector_id);
    },
  );

  app.put<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id/credential",
    async (request) => {
      return service.setCredential(request.params.connector_id, request.body);
    },
  );

  app.delete<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id/credential",
    async (request) => {
      return service.removeCredential(request.params.connector_id);
    },
  );

  app.delete<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id",
    async (request, reply) => {
      await service.remove(request.params.connector_id);
      return reply.code(204).send();
    },
  );

  app.put<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id/settings",
    async (request) => {
      return service.setSettings(request.params.connector_id, request.body);
    },
  );

  app.post<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id/probe",
    async (request) => {
      return service.probe(request.params.connector_id);
    },
  );

  app.get<{ Params: { connector_id: string } }>(
    "/api/mcp/connectors/:connector_id/tools",
    async (request) => {
      return service.tools(request.params.connector_id, queryString(request.query, "cwd") || null);
    },
  );

  app.put<{ Params: { connector_id: string; tool_name: string } }>(
    "/api/mcp/connectors/:connector_id/tools/:tool_name",
    async (request) => {
      const { decision } = parseInput(
        mcpToolGrantUpdateSchema,
        request.body,
        "Invalid MCP request",
      );
      await service.setToolGrant(
        request.params.connector_id,
        request.params.tool_name,
        decision,
        queryString(request.query, "cwd") || null,
      );
      return { ok: true };
    },
  );

  app.delete<{ Params: { connector_id: string; tool_name: string } }>(
    "/api/mcp/connectors/:connector_id/tools/:tool_name",
    async (request, reply) => {
      await service.clearToolGrant(
        request.params.connector_id,
        request.params.tool_name,
        queryString(request.query, "cwd") || null,
      );
      return reply.code(204).send();
    },
  );
}
