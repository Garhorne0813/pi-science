import { SessionCreateRepository } from "../modules/sessions/session-create-repository.js";
import { withEgressAuditSink } from "../security/egress-audit-transport.js";
import { recordSanitizedEgress } from "../security/egress-audit.js";
import { withApplicationState } from "../storage/application-state-scope.js";
import { SessionTitleRepository } from "../runtime/node/session-titles.js";
import { SessionQueueRepository } from "../modules/session/session-queue-repository.js";
import { defaultErrorHandler } from "../http/error-handler.js";
import { registerMemoryRoutes } from "../http/routes/memory-routes.js";
import { ModelConfigService } from "../model-config/model-config-service.js";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { gatewayHealthSchema } from "@pi-science/contracts";
import type { ServerConfig } from "../config/config.js";
import { routeBoundary, runtimeOwner } from "../http/runtime-boundaries.js";
import { registerSessionReadRoutes } from "../http/routes/session-routes.js";
import { registerSseRoutes } from "../http/routes/sse-routes.js";
import { registerFileReadRoutes } from "../http/routes/file-routes.js";
import { registerNodeSessionRoutes } from "../http/routes/node-session-routes.js";
import { registerSessionMessageRoutes } from "../http/routes/session-message-routes.js";
import { registerJobRoutes } from "../http/routes/job-routes.js";
import { registerArtifactRoutes } from "../http/routes/artifact-routes.js";
import { registerTurnArtifactRoutes } from "../http/routes/turn-artifact-routes.js";
import { registerSettingsRoutes } from "../http/routes/settings-routes.js";
import { registerModelRoutes } from "../http/routes/model-config-routes.js";
import { registerExecutionRoutes } from "../http/routes/execution-routes.js";
import { registerKernelExecutionRoutes } from "../http/routes/kernel-execution-routes.js";
import { registerNotebookRoutes } from "../http/routes/notebook-routes.js";
import { knownWorkspacePaths } from "../runtime/workspace/workspace-catalog.js";
import { registerCatalogRoutes } from "../http/routes/catalog-routes.js";
import { registerCitationRoutes } from "../http/routes/citation-routes.js";

import { registerProjectRoutes } from "../http/routes/project-routes.js";
import { registerMcpRoutes } from "../http/routes/mcp-routes.js";
import { createServerModules, type ServerModules } from "./server-modules.js";
import { registerEnvironmentRoutes } from "../http/routes/environment-routes.js";
import { serveFrontend } from "../http/frontend-static.js";
import { isArtifactSurfaceablePath } from "../runtime/artifacts/artifact-surface-policy.js";
import { AiTitleService } from "../runtime/title/ai-title-service.js";
import {
  internalAuthCookie,
  requestInternalToken,
  tokensMatch,
} from "../security/internal-auth.js";

export function buildApp(
  config: ServerConfig,
  modules: ServerModules = createServerModules(config),
): FastifyInstance {
  const {
    sessions: nodeSessionService,
    events,
    sessionRepository,
    runtimeCatalog,
    settings,
    mcp,
    jobs,
    memory,
    memoryBackground,
    environments,
    kernels,
    notebooks,
    stateStore,
    workspaces,
    sqliteEnabled,
  } = modules;
  let stateReady = !sqliteEnabled;
  let stateError: unknown;
  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: config.maxBodyBytes,
    requestIdHeader: "x-request-id",
    genReqId: (request) => request.headers["x-request-id"]?.toString() || randomUUID(),
  });

  const applicationStore = sqliteEnabled ? stateStore : undefined;
  const withAppState = <T>(operation: () => T): T =>
    withApplicationState(applicationStore, () =>
      applicationStore ? withEgressAuditSink(recordSanitizedEgress, operation) : operation(),
    );
  app.addHook("onRequest", (_request, _reply, done) => {
    withAppState(done);
  });

  app.addHook("onListen", async () => {
    const address = app.server.address();
    if (address && typeof address !== "string") {
      const host =
        address.address === "0.0.0.0"
          ? "127.0.0.1"
          : address.address === "::"
            ? "::1"
            : address.address;
      modules.configureBackendUrl?.(
        `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`,
      );
    }
  });

  nodeSessionService.configureLogging((level, message) => app.log[level](message));
  jobs.configureLogging((message, details) => app.log.error(details, message));
  events.configureLogging((level, message) => app.log[level](message));

  void app.register(cors, { credentials: true, origin: config.corsOrigins });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
    const pathname = request.url.split("?")[0] ?? request.url;
    const authEnabled = config.requireInternalToken !== false && Boolean(config.internalToken);
    // CORS preflight must be answered before the application-token check; the
    // actual request still has to carry the token or the HttpOnly cookie.
    if (
      authEnabled &&
      request.method !== "OPTIONS" &&
      (pathname.startsWith("/api/") || pathname === "/internal/diagnostics")
    ) {
      if (!tokensMatch(config.internalToken!, requestInternalToken(request.headers))) {
        return reply.code(401).send({ error: "control-plane authentication required" });
      }
    }
    const boundary = routeBoundary(pathname);
    if (request.url.startsWith("/api/") && !boundary) {
      return reply.code(404).send({ error: `Unknown API route: ${request.method} ${pathname}` });
    }
    // `/files/probe` is used by automatic referenced-artifact discovery. Keep
    // its metadata lookup behind the same surface policy as workspace snapshots
    // so model-authored paths cannot turn credentials into preview cards.
    if (request.method === "GET" && pathname.startsWith("/api/files/probe/")) {
      const rawPath = pathname.slice("/api/files/probe/".length);
      let candidate = rawPath;
      try {
        candidate = rawPath.split("/").map(decodeURIComponent).join("/");
      } catch {
        /* route will reject malformed encoding */
      }
      if (!isArtifactSurfaceablePath(candidate)) {
        return reply
          .code(404)
          .send({ error: "File is not available for automatic artifact discovery" });
      }
    }
  });

  // Progress appearance is UI-only state: the dedicated settings-routes
  // handler persists it through the SettingsStore without reloading Pi
  // runtimes or replacing active sessions.
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.startsWith("/api/")) {
      reply.header("x-pi-science-runtime", runtimeOwner(request.url.split("?")[0] ?? request.url));
    }
    return payload;
  });

  app.setErrorHandler(defaultErrorHandler);

  app.get("/internal/live", async () => ({
    status: "ok",
    service: "pi-science-server",
    control_plane: "node",
  }));

  app.get("/api/health", async () =>
    gatewayHealthSchema.parse({
      status: "ok",
      active_agent_workers: nodeSessionService.processCount,
      active_kernels: kernels.activeCount,
      service: "pi-science-server",
      control_plane: "node",
    }),
  );

  app.get("/internal/ready", async (_request, reply) => {
    const diagnostics = stateStore.diagnostics();
    if (sqliteEnabled && (!stateReady || diagnostics.status !== "ready")) {
      return reply.code(503).send({
        status: "not_ready",
        service: "pi-science-server",
        control_plane: "node",
        sqlite: {
          ...diagnostics,
          error:
            diagnostics.error ??
            (stateError instanceof Error
              ? stateError.message
              : String(stateError ?? "SQLite state store is not ready")),
        },
      });
    }
    return {
      status: "ready",
      service: "pi-science-server",
      control_plane: "node",
      sqlite: sqliteEnabled
        ? diagnostics
        : { status: "disabled", schema_version: null, journal_mode: null, pending_requests: 0 },
    };
  });

  // Isolate filesystem-backed diagnostics from unthrottled health probes.
  void app.register(async (diagnosticsScope) => {
    await diagnosticsScope.register(rateLimit, { global: false });
    diagnosticsScope.get(
      "/internal/diagnostics",
      { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async () => {
        const modelState = new ModelConfigService().readSync();
        return {
          sqlite: sqliteEnabled ? stateStore.diagnostics() : { status: "disabled" },
          model_resources: {
            schema_version: modelState.schema_version,
            revision: modelState.revision,
            provider_count: Object.keys(modelState.config.providers).length,
            model_count: Object.values(modelState.config.providers).reduce(
              (count, provider) => count + (provider.models?.length ?? 0),
              0,
            ),
            credential_ref_count: Object.keys(modelState.credential_refs).length,
          },
        };
      },
    );
  });

  const titles = new SessionTitleRepository(stateStore);
  if (config.nodeSessions || config.nodePiManager)
    registerSessionReadRoutes(app, sessionRepository, nodeSessionService, titles);
  if (config.nodeSse || config.nodePiManager) registerSseRoutes(app, nodeSessionService, events);
  if (config.nodeFiles) registerFileReadRoutes(app);
  if (config.nodePiManager)
    registerNodeSessionRoutes(
      app,
      nodeSessionService,
      sessionRepository,
      new AiTitleService(undefined, undefined, undefined, sessionRepository),
      titles,
      sqliteEnabled ? { mcp, events } : undefined,
      {
        ...modules,
        sessionCreates: sqliteEnabled ? new SessionCreateRepository(stateStore) : undefined,
      },
    );
  if (config.nodeJobs !== false) {
    // Keep command execution rate-limited without throttling read-only control
    // plane routes. The child scope ensures the plugin's onRoute hook sees the
    // job routes registered below while remaining isolated from the rest of
    // the application.
    void app.register(async (jobScope) => {
      await jobScope.register(rateLimit, { global: false });
      registerJobRoutes(jobScope, jobs);
    });
  }
  registerEnvironmentRoutes(app, environments);
  if (config.nodeArtifacts !== false) registerArtifactRoutes(app);
  if (config.nodeArtifacts !== false) registerTurnArtifactRoutes(app, modules.turnArtifacts);
  if (config.nodeSettings !== false)
    registerSettingsRoutes(app, nodeSessionService, settings, runtimeCatalog);
  if (sqliteEnabled) registerMcpRoutes(app, mcp, config.nodeSettings !== false);
  if (config.nodeSettings !== false) {
    registerModelRoutes(app, nodeSessionService, settings);
  }
  if (config.nodeExecutions !== false) registerExecutionRoutes(app, jobs, modules.executions);
  if (config.nodeExecutions !== false)
    registerKernelExecutionRoutes(app, config, environments, kernels, modules.executions);
  registerNotebookRoutes(app, notebooks, config.internalToken);
  if (config.nodeCatalog !== false) registerCitationRoutes(app);
  if (config.nodeCatalog !== false)
    registerCatalogRoutes(
      app,
      jobs,
      sqliteEnabled ? workspaces : undefined,
      nodeSessionService,
      sessionRepository,
    );
  if (config.nodeProject !== false) {
    registerProjectRoutes(app, memory, memoryBackground);
    registerMemoryRoutes(
      app,
      memory,
      memoryBackground,
      nodeSessionService,
      config.internalToken,
      modules.sessionRegistry,
    );
  }

  app.addHook("onReady", async () =>
    withAppState(async () => {
      await stateStore.start();
      if (sqliteEnabled) {
        try {
          await settings.read();
          await mcp.ensureBuiltins();
          stateReady = true;
        } catch (error) {
          stateError = error;
          app.log.error({ err: error }, "SQLite state initialization failed");
        }
      }
      if (!sqliteEnabled || stateReady) {
        try {
          const recovered = await environments.recoverInterruptedInstalls();
          if (recovered)
            app.log.info({ recovered }, "Recovered interrupted Python package installs");
        } catch (error) {
          app.log.warn({ err: error }, "Python package install recovery failed");
        }

        await jobs.startReconciliation(async () =>
          sqliteEnabled
            ? (await workspaces.listKnown()).map((workspace) => workspace.path)
            : await knownWorkspacePaths(),
        );
        memoryBackground.start();
      }
    }),
  );
  if (config.nodePiManager) {
    registerSessionMessageRoutes(app, nodeSessionService, sessionRepository, {
      queue: new SessionQueueRepository(stateStore),
      steers: modules.steerRequests,
      knownWorkspaces: async () =>
        sqliteEnabled && stateReady
          ? (await workspaces.listKnown()).map((workspace) => workspace.path)
          : knownWorkspacePaths(),
    });
  }
  app.addHook("onClose", async () => {
    // Stop producers before draining runtimes; storage is always closed last.
    const failures: unknown[] = [];
    for (const stop of [
      () => memoryBackground.stop(),
      () => nodeSessionService.shutdownAll(),
      () => jobs.shutdown(),
      () => kernels.shutdownAll(),
      () => notebooks.shutdown(),
      () => stateStore.close(),
    ]) {
      try {
        await stop();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Server shutdown failed");
  });
  if (config.nodePiManager) {
    app.all("/api/sessions/*", async (request, reply) =>
      reply.code(404).send({
        ok: false,
        code: "not_found",
        error: `Unknown Node conversation route: ${request.method} ${request.url.split("?")[0]}`,
      }),
    );
  }

  app.setNotFoundHandler(async (request, reply) => {
    if (
      request.method !== "GET" ||
      request.url.startsWith("/api/") ||
      request.url.startsWith("/docs") ||
      request.url.startsWith("/openapi.json")
    ) {
      return reply.code(404).send({ error: `Route ${request.method} ${request.url} not found` });
    }
    const served = await serveFrontend(new URL(request.url, "http://localhost").pathname);
    if ("error" in served) return reply.code(404).send({ error: served.error });
    if (
      config.requireInternalToken !== false &&
      config.internalToken &&
      served.type.startsWith("text/html")
    ) {
      reply.header("set-cookie", internalAuthCookie(config.internalToken));
    }
    return reply.type(served.type).header("cache-control", served.cacheControl).send(served.stream);
  });

  return app;
}
