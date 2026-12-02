/** Playwright-managed mock server for the visual regression suite.
 *
 *  Started and stopped by playwright.visual.config.ts's webServer block for
 *  the duration of a `test:visual` run only — it never runs persistently and
 *  is never used during development.
 *
 *  Responsibilities:
 *  - Serve the production build (frontend/dist) with an SPA fallback.
 *  - Serve a fixed /api/* surface (REST + a real keep-alive SSE stream) from
 *    fixtures/data.mjs so screenshots are deterministic: same data, same
 *    times, same order, every run.
 *
 *  Hardiness contract: no request may crash the process. Malformed input
 *  (bad URI syntax, bad percent-encoding) returns 400; handler failures
 *  return 500; SIGTERM/SIGINT shut the server down cleanly so Playwright
 *  never leaves a zombie listening on the port.
 */

import { providerViewsFixture } from "../../fixtures/provider-views.ts";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FIXTURES, VISUAL_ACTIVITY_SESSION, VISUAL_CWD, VISUAL_LANDING_CWD, VISUAL_SESSION } from "./data.mjs";

const distRoot = resolve(fileURLToPath(new URL("../../../dist", import.meta.url)));
const port = Number(process.env.PORT || 4173);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json",
};

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function sendFile(res, filePath) {
  const data = await readFile(filePath);
  res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream", "Content-Length": data.length });
  res.end(data);
}

function sendSse(res, sessionId) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // Settled conversation: the session is idle from the first byte. Keeping
  // the socket open (with periodic comments) holds EventSource in OPEN state,
  // so the UI shows the deterministic "ready" state instead of reconnecting.
  send("operation.settled", { type: "operation.settled", status: "completed", sessionId });
  const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  const stop = () => clearInterval(keepAlive);
  res.on("close", stop);
  res.on("error", stop);
}

const sessionApprovals = new Map();

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;
  const method = req.method || "GET";
  const log = () => console.log(`[mock] ${method} ${pathname}${searchParams.size ? `?${searchParams}` : ""}`);

  // Health probe (also the webServer readiness URL).
  if (method === "GET" && pathname === "/api/health") {
    log();
    return json(res, 200, { status: "ok" });
  }

  // Projects page.
  if (method === "GET" && pathname === "/api/workspaces") {
    log();
    return json(res, 200, FIXTURES.workspaces);
  }
  if (method === "GET" && pathname === "/api/workspaces/pinned") {
    log();
    return json(res, 200, { paths: [] });
  }

  // Native model configuration; keep this in sync with the live settings contract.
  if (method === "GET" && pathname === "/api/model-config") return json(res, 200, { schema_version: 1, backend: "pi_ai_v1", revision: 1, config: { providers: {} }, credential_refs: {}, keyless_providers: [], legacy_providers: [], aliases: {}, providers: [] });
  if (method === "GET" && pathname === "/api/model-config/catalog") return json(res, 200, { revision: 1, providers: [{ id: "deepseek", name: "DeepSeek", configured: true, source: "builtin", editable: true, legacy: false, revision: 1, config: null, authentication: { source: "managed", resolved: true }, auth_capabilities: { api_key: true, environment: true, keyless: false, subscription: false }, allowed_actions: ["details", "credential"], models: FIXTURES.config.available_models.map(m => ({ id: m.model, name: m.label, available: true, contextWindow: m.context_window, maxTokens: 8192, thinking_levels: m.thinking_levels, input: ["text"], source: "configured" })) }] });
  // Settings / model config.
  if (method === "GET" && pathname === "/api/provider-views") return json(res, 200, providerViewsFixture(FIXTURES.config));
  if (method === "GET" && pathname === "/api/settings/config") {
    log();
    return json(res, 200, FIXTURES.config);
  }

  if (method === "GET" && pathname === "/api/model-selection/default") {
    return json(res, 200, { scope: "default", selection: { model: FIXTURES.config.model, thinking: FIXTURES.config.thinking } });
  }
  if (method === "GET" && pathname === "/api/model-selection/catalog") {
    return json(res, 200, { available_models: FIXTURES.config.available_models });
  }

  // Session list + lazy creation.
  if (method === "GET" && pathname === "/api/sessions") {
    log();
    // The landing fixture cwd must stay session-free so the workspace route
    // renders the true landing hero and never auto-navigates into a session.
    if (searchParams.get("cwd") === VISUAL_LANDING_CWD) {
      return json(res, 200, []);
    }
    return json(res, 200, FIXTURES.sessions);
  }
  if (method === "POST" && pathname === "/api/sessions") {
    log();
    return json(res, 200, { id: "visual-created-session", cwd: VISUAL_CWD, project_id: "proj-visual-demo" });
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)(\/[^?]*)?$/.exec(pathname);
  if (sessionMatch) {
    let sessionId;
    try {
      sessionId = decodeURIComponent(sessionMatch[1]);
    } catch {
      return json(res, 400, { error: "malformed percent-encoding in session id" });
    }
    const sub = sessionMatch[2] || "";

    if (sub === "/approval-mode") {
      const key = JSON.stringify([searchParams.get("cwd"), sessionId]);
      const current = sessionApprovals.get(key) ?? { mode: "ask", revision: 0 };
      if (method === "GET") return json(res, 200, current);
      if (method === "PUT") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        let input;
        try { input = JSON.parse(Buffer.concat(chunks).toString()); }
        catch { return json(res, 400, { error: "invalid approval JSON" }); }
        if (!["ask", "auto", "full"].includes(input.mode) || input.mode === "full" && input.acknowledgeFullAccess !== true) {
          return json(res, 400, { error: "invalid approval mode or missing full-access acknowledgement" });
        }
        if (input.revision !== current.revision) return json(res, 409, { error: "approval mode changed" });
        const next = { mode: input.mode, revision: current.revision + 1 };
        sessionApprovals.set(key, next);
        return json(res, 200, next);
      }
    }
    if (method === "GET" && sub === "/model-selection") {
      return json(res, 200, { scope: "session", session_id: sessionId, selection: { model: FIXTURES.sessionState.model, thinking: FIXTURES.sessionState.thinking } });
    }
    if (method === "GET" && sub === "/messages/index") {
      log();
      return json(res, 200, sessionId === VISUAL_ACTIVITY_SESSION ? FIXTURES.activityUserMessageIndex : FIXTURES.userMessageIndex);
    }
    if (method === "GET" && sub === "/messages") {
      log();
      return json(res, 200, {
        messages: sessionId === VISUAL_ACTIVITY_SESSION ? FIXTURES.activityHistory : sessionId === FIXTURES.sessions[0].id ? FIXTURES.history : [],
        next_cursor: null,
        has_more: false,
        snapshot_version: "fixture-v1",
      });
    }
    if (method === "GET" && sub === "/state") {
      log();
      return json(res, 200, { ...FIXTURES.sessionState, id: sessionId });
    }
    if (method === "GET" && sub === "/artifacts") {
      log();
      return json(res, 200, { turns: sessionId === VISUAL_ACTIVITY_SESSION ? [] : FIXTURES.artifactTurns });
    }
    if (method === "GET" && sub === "/events") {
      log();
      return sendSse(res, sessionId);
    }
    if ((method === "POST" || method === "PATCH" || method === "PUT") && sub === "/title") {
      log();
      return json(res, 200, {});
    }
    if (method === "POST" && (sub === "/prompt" || sub === "/resume" || sub === "/abort")) {
      log();
      return json(res, 200, { ok: true });
    }
  }

  // File browser + file content.
  if (method === "GET" && pathname === "/api/files") {
    log();
    // The real endpoint lists direct children of the requested directory.
    const subdir = searchParams.get("subdir") || "";
    const entries = FIXTURES.files
      .filter(entry => {
        const slash = entry.path.lastIndexOf("/");
        return (slash < 0 ? "" : entry.path.slice(0, slash)) === subdir;
      })
      .sort((left, right) =>
        Number(right.isDir) - Number(left.isDir) || left.name.localeCompare(right.name),
      );
    return json(res, 200, entries);
  }
  if (method === "GET" && pathname === "/api/files/breadcrumbs") {
    log();
    return json(res, 200, []);
  }
  if (method === "GET" && pathname.startsWith("/api/files/")) {
    log();
    let filePath;
    try {
      filePath = decodeURIComponent(pathname.slice("/api/files/".length));
    } catch {
      return json(res, 400, { error: "malformed percent-encoding in file path" });
    }
    if (filePath === "analysis/report.md") {
      return json(res, 200, { encoding: "utf8", data: FIXTURES.reportMarkdown });
    }
    return json(res, 404, { error: "fixture file not found", file: filePath });
  }


  // Unified Memory and independently retained research archives.
  if(method==='GET'&&pathname==='/api/memory/categories')return json(res,200,{categories:[]});
  if(method==='GET'&&pathname==='/api/memory/project-settings')return json(res,200,{autoRecall:true});
  if(method==='GET'&&pathname==='/api/memory/summary')return json(res,200,{pendingCount:0,enabled:false});
  if(method==='GET'&&pathname==='/api/memory/records')return json(res,200,{records:[]});
  if(method==='GET'&&pathname==='/api/memory/reviews')return json(res,200,{records:[],proposals:[]});
  if(method==='GET'&&pathname==='/api/memory/background-runs')return json(res,200,{runs:[]});
  if(method==='GET'&&pathname==='/api/memory/settings')return json(res,200,{enabled:false,revision:0,review:{mode:'smart',scientificClaimsRequireHuman:true},recall:{enabled:true,maxItemsPerTurn:6,maxProfileItems:12,maxTokensPerTurn:2500},extraction:{enabled:false,model:'inherit',minMessages:3},dream:{enabled:false,mode:'manual',allowedWindow:{enabled:true,start:'00:00',end:'06:00',timeZone:'UTC'},requireIdle:true,idleMinutes:30,minNewItems:3,oncePerWindow:true,intervalHours:24,minIntervalHours:24,maxRuntimeMinutes:10,updatePolicy:'suggest_only',model:'inherit'},budget:{dailyTokens:30000,perRunTokens:6000,dailyCostUsd:1}});
  if(method==='GET'&&pathname==='/api/project/archives')return json(res,200,{archives:[]});
  if (method === "GET" && pathname === "/api/executions") {
    log();
    const sessionId = searchParams.get("session_id");
    const executions = sessionId === VISUAL_SESSION ? FIXTURES.executions : [];
    const limit = Number(searchParams.get("limit") ?? 100);
    const offset = Number(searchParams.get("offset") ?? 0);
    const status_counts = {};
    for (const run of executions) status_counts[run.status] = (status_counts[run.status] ?? 0) + 1;
    return json(res, 200, { executions: executions.slice(offset, offset + limit), total: executions.length, filtered_total: executions.length, offset, limit, status_counts });
  }
  if (method === "GET" && pathname === "/api/executions/events") {
    log();
    return sendSse(res, "executions");
  }
  if (method === "GET" && pathname === "/api/settings/subagents/discovery") {
    log();
    return json(res, 200, []);
  }
  if (method === "GET" && pathname.endsWith("/commands")) {
    log();
    return json(res, 200, []);
  }

  // Anything else: make the gap visible in the test output instead of
  // silently returning a shape the app cannot use.
  log();
  return json(res, 501, { error: `mock server does not handle ${method} ${pathname}` });
}

const server = createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      return json(res, 400, { error: "malformed request URI" });
    }

    if (url.pathname.startsWith("/api/")) {
      return await handleApi(req, res, url);
    }

    let filePath;
    try {
      filePath = normalize(join(distRoot, decodeURIComponent(url.pathname)));
    } catch {
      return json(res, 400, { error: "malformed percent-encoding in path" });
    }
    if (!filePath.startsWith(distRoot)) {
      res.writeHead(403);
      return res.end("forbidden");
    }
    try {
      const info = await stat(filePath);
      if (info.isFile()) return sendFile(res, filePath);
    } catch {
      // fall through to the SPA fallback
    }
    try {
      await sendFile(res, join(distRoot, "index.html"));
    } catch {
      res.writeHead(500);
      res.end("dist/index.html missing — run `pnpm --filter frontend build` before `test:visual`");
    }
  } catch (error) {
    console.error("[mock] request handler failed:", error);
    try {
      json(res, 500, { error: "mock server request handler failed" });
    } catch {
      // The response may already be half-sent; nothing more we can do.
    }
  }
});

server.on("error", (error) => {
  console.error(`[mock] server error: ${error.message}`);
  process.exit(1);
});

// Playwright stops webServer processes with SIGTERM (then SIGKILL). Close the
// listener and every open socket so SSE keep-alive handles never hold the
// port hostage between runs.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[mock] ${signal} received, shutting down`);
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  // If close() cannot finish (e.g. a stuck socket), do not hang the run.
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(port, "127.0.0.1", () => {
  console.log(`[mock] visual fixture server on http://127.0.0.1:${port} serving ${distRoot}`);
});
