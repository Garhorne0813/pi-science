import Fastify from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import type { McpConnectorService } from "../../mcp/connector-service.js";
import type { JobCoordinator } from "../../runtime/jobs/job-coordinator.js";
import { defaultErrorHandler } from "../error-handler.js";
import { registerFileReadRoutes } from "./file-routes.js";
import { registerJobRoutes } from "./job-routes.js";
import { registerMcpRoutes } from "./mcp-routes.js";

it("keeps MCP input issues local and passes parser and service failures to the parent", async () => {
  const app = Fastify({ bodyLimit: 64, requestIdHeader: "x-request-id" });
  app.setErrorHandler(defaultErrorHandler);
  const service = {
    list: async () => z.string().parse(42),
  } as unknown as McpConnectorService;
  registerMcpRoutes(app, service);
  const headers = { "x-request-id": "test-id" };
  app.get("/outside", async () => {
    throw new Error("private detail");
  });

  try {
    const invalid = await app.inject({
      method: "POST",
      url: "/api/mcp/runtime/connect",
      payload: {},
      headers,
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({
      error: "Invalid MCP request",
      code: "invalid_request",
      issues: expect.arrayContaining([expect.objectContaining({ path: ["connectorId"] })]),
    });
    const oversized = await app.inject({
      method: "POST",
      url: "/api/mcp/runtime/connect",
      payload: { value: "x".repeat(80) },
      headers,
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json()).toEqual({ error: "request body too large", request_id: "test-id" });

    for (const url of ["/api/mcp/connectors", "/outside"]) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: "internal server error", request_id: "test-id" });
    }
  } finally {
    await app.close();
  }
});

it("preserves route-specific workspace status codes and job field paths", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-http-workspace-"));
  const app = Fastify();
  registerFileReadRoutes(app);
  app.register(async (scope) => registerJobRoutes(scope, {} as JobCoordinator));
  try {
    const files = await app.inject({ url: "/api/files?cwd=" });
    expect(files.statusCode).toBe(403);
    expect(files.json()).toEqual({ error: "Error: Workspace path is required" });

    const probe = await app.inject({ url: "/api/files/probe/notes.txt?cwd=" });
    expect(probe.statusCode).toBe(404);
    expect(probe.json()).toEqual(files.json());

    const duplicate = await app.inject({
      method: "POST",
      url: "/api/jobs/capabilities?cwd=one&cwd=two",
    });
    expect(duplicate.statusCode).toBe(400);
    expect(duplicate.json()).toEqual({
      error: { code: "invalid_request", fields: ["cwd"], message: "cwd must be a string" },
      request_id: expect.any(String),
    });

    const denied = await app.inject({
      url: `/api/jobs?cwd=${encodeURIComponent(join(cwd, "missing"))}`,
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({
      error: { code: "workspace_invalid", message: expect.stringContaining("ENOENT") },
      request_id: expect.any(String),
    });
  } finally {
    await app.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
