#!/usr/bin/env node
/**
 * Reproducible build & dev-server module-graph benchmark (S0).
 *
 * Usage:
 *   node scripts/perf/bench-build-dev.mjs [--builds=10] [--dev-runs=5] [--variant=label] [--out=path.json]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { collectEnvironmentMeta, summarize } from "./stats.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = fs.realpathSync(path.resolve(__dirname, "../.."));

function parseArgs(argv) {
  const args = { builds: 10, devRuns: 5, variant: "HEAD", out: null, frontendDir: FRONTEND_DIR };
  for (const token of argv) {
    if (token.startsWith("--builds=")) args.builds = Number(token.split("=")[1]);
    else if (token.startsWith("--dev-runs=")) args.devRuns = Number(token.split("=")[1]);
    else if (token.startsWith("--variant=")) args.variant = token.split("=")[1];
    else if (token.startsWith("--out=")) args.out = token.split("=")[1];
    else if (token.startsWith("--frontend-dir=")) args.frontendDir = fs.realpathSync(token.split("=")[1]);
  }
  return args;
}

function runViteBuild(cwd) {
  const t0 = performance.now();
  const out = execFileSync(
    process.execPath,
    [path.join(cwd, "node_modules/vite/bin/vite.js"), "build"],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const wallMs = performance.now() - t0;
  const m = /built in ([0-9.]+)(m?s)/.exec(out);
  const viteMs = m ? (m[2] === "ms" ? parseFloat(m[1]) : parseFloat(m[1]) * 1000) : null;
  return { wallMs, viteMs };
}

function inspectDist(frontendDir) {
  const distDir = path.join(frontendDir, "dist");
  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  const assetsDir = path.join(distDir, "assets");
  const files = fs.readdirSync(assetsDir);
  const jsFiles = files.filter((f) => f.endsWith(".js"));
  const cssFiles = files.filter((f) => f.endsWith(".css"));
  const initialJsNames = [...html.matchAll(/(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]);
  const initialCssNames = [...html.matchAll(/href="\/assets\/([^"]+\.css)"/g)].map((m) => m[1]);

  const measureGroup = (names) => {
    let raw = 0, gzip = 0, brotli = 0;
    for (const f of names) {
      const buf = fs.readFileSync(path.join(assetsDir, f));
      raw += buf.byteLength;
      gzip += gzipSync(buf).byteLength;
      brotli += brotliCompressSync(buf).byteLength;
    }
    return {
      count: names.length,
      rawKB: Number((raw / 1024).toFixed(1)),
      gzipKB: Number((gzip / 1024).toFixed(1)),
      brotliKB: Number((brotli / 1024).toFixed(1)),
    };
  };

  let combinedCss = "";
  for (const f of initialCssNames) combinedCss += fs.readFileSync(path.join(assetsDir, f), "utf8");

  let bundleBudgetPass = true;
  try {
    execFileSync(process.execPath, ["scripts/check-bundle-budget.mjs"], { cwd: frontendDir, stdio: "ignore" });
  } catch {
    bundleBudgetPass = false;
  }

  return {
    totalJsChunks: jsFiles.length,
    totalCssChunks: cssFiles.length,
    modulepreloads: (html.match(/modulepreload/g) || []).length,
    initialJs: measureGroup(initialJsNames),
    totalJs: measureGroup(jsFiles),
    initialCss: measureGroup(initialCssNames),
    hasAstryxBaseLayer: combinedCss.includes("@layer astryx-base"),
    hasAstryxThemeLayer: combinedCss.includes("@layer astryx-theme"),
    bundleBudgetPass,
  };
}

function runDevWalk(frontendDir, cold) {
  const helper = `
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const frontendDir = ${JSON.stringify(frontendDir)};
const cold = ${JSON.stringify(cold)};
if (cold) {
  fs.rmSync(path.join(frontendDir, "node_modules/.vite"), { recursive: true, force: true });
}
const { createServer } = await import(path.join(frontendDir, "node_modules/vite/dist/node/index.js"));
const t0 = performance.now();
const server = await createServer({
  root: frontendDir,
  configFile: path.join(frontendDir, "vite.config.ts"),
  server: { middlewareMode: true, hmr: false, fs: { allow: [path.dirname(frontendDir)] } },
  appType: "custom",
  logLevel: "silent",
});
const serverCreateMs = performance.now() - t0;
const env = server.environments.client;
const visited = new Set();
const queue = [
  "/src/main.tsx",
  "/src/app/routes/LiveSessionPage.tsx",
  "/src/components/settings/SettingsDialog.tsx",
  "/src/components/inspector/TablePreview.tsx",
  "/src/app/routes/RunsPage.tsx",
];
const importRe = /(?:import|export)\\s+(?:[^'"]*?\\s+from\\s+)?['"]([^'"]+)['"]/g;
const tW0 = performance.now();
let astryxModules = 0;
let errors = 0;
while (queue.length > 0) {
  const url = queue.shift();
  if (visited.has(url)) continue;
  visited.add(url);
  if (url.includes("@astryxdesign") || url.includes("astryx")) astryxModules++;
  try {
    const res = await env.transformRequest(url);
    if (res?.code) {
      for (const m of res.code.matchAll(importRe)) {
        const spec = m[1];
        if (spec.startsWith("/") && !spec.startsWith("/@vite") && !spec.includes(".css") && !visited.has(spec)) {
          queue.push(spec);
        }
      }
    }
  } catch {
    errors++;
  }
}
const walkMs = performance.now() - tW0;
await server.close();
console.log(JSON.stringify({ serverCreateMs: Number(serverCreateMs.toFixed(2)), walkMs: Number(walkMs.toFixed(2)), modules: visited.size, astryxModules, errors }));
`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", helper], {
    cwd: frontendDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = out.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = path.resolve(args.frontendDir, "..");

// 1 warmup build + N measured builds
runViteBuild(args.frontendDir);
const buildWall = [];
const buildVite = [];
for (let i = 0; i < args.builds; i += 1) {
  const r = runViteBuild(args.frontendDir);
  buildWall.push(r.wallMs);
  if (r.viteMs != null) buildVite.push(r.viteMs);
}

const dist = inspectDist(args.frontendDir);

const devCold = [];
const devWarm = [];
let devMeta = null;
for (let i = 0; i < args.devRuns; i += 1) {
  const rCold = runDevWalk(args.frontendDir, true);
  devCold.push(rCold.walkMs);
  if (i === 0) devMeta = rCold;
  const rWarm = runDevWalk(args.frontendDir, false);
  devWarm.push(rWarm.walkMs);
}

const result = {
  scenario_id: "build_and_dev_5_entries",
  variant: args.variant,
  environment: collectEnvironmentMeta(repoRoot),
  prodBuildWallMs: summarize(buildWall),
  prodBuildViteMs: summarize(buildVite),
  dist,
  devColdWalkMs: summarize(devCold),
  devWarmWalkMs: summarize(devWarm),
  devMeta,
};

const json = JSON.stringify(result, null, 2);
if (args.out) {
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, json);
}
console.log(json);
