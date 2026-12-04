import fs from "node:fs";
import path from "node:path";

export const BENCH_CWD = "/workspace/demo-lab";
export const BENCH_SESSION_ID = "sess-000";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

export function makeCsvData(rows = 500, cols = 12, prefix = "GENE") {
  const baseHeaders = [
    "gene_id", "symbol", "log2fc", "pvalue", "padj", "baseMean",
    "stat", "chr", "start", "end", "biotype", "pathway",
  ];
  const headers = Array.from({ length: cols }, (_, c) => baseHeaders[c] ?? `col_${c}`);
  const lines = [headers.join(",")];
  for (let i = 0; i < rows; i += 1) {
    const row = [
      `ENSG${String(100000 + i)}`,
      `${prefix}_${i}`,
      ((i % 97) / 10 - 4.8).toFixed(3),
      Math.pow(10, -(i % 12)).toExponential(2),
      Math.pow(10, -(i % 10)).toExponential(2),
      (100 + i * 3.7).toFixed(1),
      ((i % 50) / 3).toFixed(2),
      `chr${(i % 22) + 1}`,
      String(i * 1000),
      String(i * 1000 + 850),
      "protein_coding",
      `Pathway_${i % 15}`,
    ];
    for (let c = 12; c < cols; c += 1) row.push(`val_${i}_${c}`);
    lines.push(row.slice(0, cols).join(","));
  }
  return lines.join("\n");
}

export function makeBenchFixtures({ sessionCount = 120, csvRows = 500 } = {}) {
  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const sessions = Array.from({ length: sessionCount }, (_, i) => ({
    id: `sess-${String(i).padStart(3, "0")}`,
    name: `RNA-seq Pathway Analysis Run #${i + 1}`,
    cwd: BENCH_CWD,
    project_id: "proj-1",
    updated_at: new Date(now - i * 3600_000).toISOString(),
    created_at: new Date(now - i * 7200_000).toISOString(),
    message_count: 12,
    working: false,
  }));

  const csvDataA = makeCsvData(csvRows, 12, "GENE");
  const csvDataB = makeCsvData(csvRows, 12, "ALTGENE");

  const files = [
    { name: "results.csv", path: "results.csv", isDir: false, size: csvDataA.length, mtime: now },
    { name: "results_b.csv", path: "results_b.csv", isDir: false, size: csvDataB.length, mtime: now - 250 },
    { name: "README.md", path: "README.md", isDir: false, size: 120, mtime: now - 500 },
    ...Array.from({ length: 197 }, (_, i) => ({
      name: `sample_${String(i).padStart(3, "0")}.tsv`,
      path: `sample_${String(i).padStart(3, "0")}.tsv`,
      isDir: false,
      size: 4096 + i * 100,
      mtime: now - (i + 3) * 1000,
    })),
  ];

  const memories = Array.from({ length: 80 }, (_, i) => ({
    id: `mem-${i}`,
    scope: "project",
    category: i % 2 === 0 ? "protocol" : "finding",
    title: `Experimental finding #${i + 1}`,
    content: `Detailed scientific note about differential expression cluster ${i}. Verified with p < 0.001 across replicates.`,
    tags: ["rna-seq", `cluster-${i % 10}`],
    confidence: 0.9,
    status: "active",
    created_at: new Date(now - i * 86400_000).toISOString(),
    updated_at: new Date(now - i * 3600_000).toISOString(),
    source_session_id: BENCH_SESSION_ID,
  }));

  const executions = Array.from({ length: 150 }, (_, i) => ({
    execution_id: `exec-${String(i).padStart(3, "0")}`,
    id: `exec-${String(i).padStart(3, "0")}`,
    kind: i % 3 === 0 ? "command" : i % 3 === 1 ? "python" : "tool",
    producer: "bash",
    surface: "conversation",
    status: i % 7 === 0 ? "failed" : "completed",
    title: `Analyze batch ${i}`,
    command: `python scripts/analyze_sample.py --batch ${i}`,
    created_at: new Date(now - (i + 1) * 60_000).toISOString(),
    started_at: new Date(now - (i + 1) * 60_000).toISOString(),
    ended_at: new Date(now - (i + 1) * 60_000 + 4200 + (i % 9) * 300).toISOString(),
    correlation: { session_id: BENCH_SESSION_ID, turn_id: `t-${i}` },
    result: { exit_code: i % 7 === 0 ? 1 : 0, output_preview: `Processed batch ${i}`, artifacts: [] },
  }));

  const projects = Array.from({ length: 40 }, (_, i) => ({
    path: i === 0 ? BENCH_CWD : `/workspace/project-${i}`,
    name: i === 0 ? "demo-lab" : `project-${i}`,
    sessionCount: 12,
    lastActivity: new Date(now - i * 3600_000).toISOString(),
  }));

  const models = Array.from({ length: 40 }, (_, i) => ({
    model: `provider-${i % 5}/model-${i}`,
    label: `Scientific Model ${i} (Pro)`,
    provider: `provider-${i % 5}`,
    context_window: 128000,
    thinking_levels: ["off", "low", "medium", "high"],
  }));

  const config = {
    model: models[0].model,
    thinking: "medium",
    available_models: models,
    providers: {},
    approval_mode: "ask",
  };

  return {
    sessions,
    files,
    csvDataA,
    csvDataB,
    readme: "# Demo Lab\n\nNon-table file for unmount checks.",
    memories,
    executions,
    projects,
    models,
    config,
  };
}

export async function attachBenchRoutes(page, distDir, fix) {
  const assetRequests = [];
  await page.route("http://bench.local/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname.startsWith("/api/")) {
      const ok = (body) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      if (pathname === "/api/health") return ok({ status: "ok" });
      if (pathname === "/api/workspaces") return ok(fix.projects);
      if (pathname === "/api/workspaces/pinned") return ok({ paths: [] });
      if (pathname === "/api/sessions") return ok(fix.sessions);
      if (pathname === "/api/settings/config") return ok(fix.config);
      if (pathname === "/api/model-selection/default") return ok({ scope: "default", selection: { model: fix.config.model, thinking: "medium" } });
      if (pathname === "/api/model-selection/catalog") return ok({ available_models: fix.models });
      if (pathname === "/api/model-config") return ok({ schema_version: 1, backend: "pi_ai_v1", revision: 1, config: { providers: {} }, credential_refs: {}, keyless_providers: [], legacy_providers: [], aliases: {}, providers: [] });
      if (pathname === "/api/model-config/catalog") return ok({ revision: 1, providers: [] });
      if (pathname === "/api/provider-views") return ok({ providers: [] });
      if (pathname === "/api/files") return ok(fix.files);
      if (pathname === "/api/files/breadcrumbs") return ok([]);
      if (pathname === "/api/files/results.csv") return ok({ encoding: "utf8", data: fix.csvDataA });
      if (pathname === "/api/files/results_b.csv") return ok({ encoding: "utf8", data: fix.csvDataB });
      if (pathname === "/api/files/README.md") return ok({ encoding: "utf8", data: fix.readme });
      if (pathname === "/api/executions") return ok({ executions: fix.executions, total: fix.executions.length, filtered_total: fix.executions.length, offset: 0, limit: 150 });
      if (pathname.endsWith("/events")) {
        return route.fulfill({
          status: 200,
          contentType: "text/event-stream",
          body: `event: operation.settled\ndata: ${JSON.stringify({ type: "operation.settled", status: "completed", sessionId: BENCH_SESSION_ID })}\n\n`,
        });
      }
      if (pathname.endsWith("/messages")) {
        return ok({
          messages: [
            { id: "u1", role: "user", content: "Analyze pathways" },
            { id: "a1", role: "assistant", content: "## Analysis\n\nComplete." },
          ],
          next_cursor: null,
          has_more: false,
        });
      }
      if (pathname.endsWith("/messages/index")) return ok({ messages: [{ id: "u1", text: "Analyze pathways" }] });
      if (pathname.endsWith("/state")) return ok({ id: BENCH_SESSION_ID, cwd: BENCH_CWD, model: fix.config.model, thinking: "medium", working: false });
      if (pathname.endsWith("/artifacts")) return ok({ turns: [] });
      if (pathname.endsWith("/approval-mode")) return ok({ mode: "ask", revision: 0 });
      if (pathname.endsWith("/model-selection")) return ok({ scope: "session", session_id: BENCH_SESSION_ID, selection: { model: fix.config.model, thinking: "medium" } });
      if (pathname.endsWith("/stats")) return ok({ input_tokens: 1200, output_tokens: 450, total_cost: 0.01 });
      if (pathname.endsWith("/queue")) return ok({ entries: [], paused: false });
      if (pathname === "/api/memory/records") return ok({ records: fix.memories });
      if (pathname === "/api/memory/categories") return ok({ categories: [{ id: "protocol", label: "Protocol" }, { id: "finding", label: "Finding" }] });
      if (pathname.startsWith("/api/memory/")) return ok({ categories: [], records: fix.memories, proposals: [], runs: [], enabled: true, pendingCount: 0, autoRecall: true, extraction: { enabled: false } });
      return ok({});
    }

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    let filePath = path.join(distDir, rel);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, "index.html");
    }
    const body = fs.readFileSync(filePath);
    assetRequests.push({ pathname, bytes: body.byteLength });
    return route.fulfill({
      status: 200,
      contentType: MIME[path.extname(filePath)] || "application/octet-stream",
      body,
    });
  });
  return { assetRequests };
}
