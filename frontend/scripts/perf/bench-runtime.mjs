#!/usr/bin/env node
/**
 * Reproducible real-page runtime & E2E breakdown benchmark (S0 / R24 / R26 / R27).
 *
 * Measures a built frontend `dist/` directory in headless Chromium across:
 *   1. Workspace (120 sessions): cold load, pre/post-GC resources, menu open/close + trigger identity & focus return, typing
 *   2. FilesPage (500x12 CSV): cold & warm E2E breakdown (click->visible, fetch, lazy chunk, Script, RecalcStyle, Layout, Paint/other),
 *      mounted rows/cols/cells, pure-table vs full-page DOM, single-scrollport check
 *   3. RunsPage (150 executions), MemoryPage (80 records), ProjectsPage (40 projects), SettingsPage
 *
 * Usage:
 *   node scripts/perf/bench-runtime.mjs [--dist=dist] [--runs=10] [--variant=HEAD] [--out=path.json]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../browser-executable.mjs";
import { BENCH_CWD, BENCH_SESSION_ID, attachBenchRoutes, makeBenchFixtures } from "./fixtures.mjs";
import { collectEnvironmentMeta, summarize } from "./stats.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = fs.realpathSync(path.resolve(__dirname, "../.."));
const REPO_ROOT = path.resolve(FRONTEND_DIR, "..");

function parseArgs(argv) {
  const args = {
    dist: path.join(FRONTEND_DIR, "dist"),
    runs: 10,
    variant: "HEAD",
    out: null,
  };
  for (const token of argv) {
    if (token.startsWith("--dist=")) args.dist = path.resolve(token.split("=")[1]);
    else if (token.startsWith("--runs=")) args.runs = Number(token.split("=")[1]);
    else if (token.startsWith("--variant=")) args.variant = token.split("=")[1];
    else if (token.startsWith("--out=")) args.out = path.resolve(token.split("=")[1]);
  }
  return args;
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch {
    const executablePath = await resolveBrowserExecutable();
    return await chromium.launch({ headless: true, executablePath });
  }
}

async function getMetrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  return {
    cdpNodes: map.Nodes ?? 0,
    listeners: map.JSEventListeners ?? 0,
    layoutCount: map.LayoutCount ?? 0,
    layoutMs: (map.LayoutDuration ?? 0) * 1000,
    recalcCount: map.RecalcStyleCount ?? 0,
    recalcMs: (map.RecalcStyleDuration ?? 0) * 1000,
    scriptMs: (map.ScriptDuration ?? 0) * 1000,
    taskMs: (map.TaskDuration ?? 0) * 1000,
    heapMB: (map.JSHeapUsedSize ?? 0) / (1024 * 1024),
  };
}

async function forceGc(cdp, times = 2) {
  for (let i = 0; i < times; i += 1) {
    await cdp.send("HeapProfiler.collectGarbage");
  }
}

async function inspectTableDom(page) {
  return await page.evaluate(() => {
    const table = document.querySelector("table");
    if (!table) return { hasTable: false };
    const allTr = Array.from(table.querySelectorAll("tbody tr"));
    const dataTr = allTr.filter((tr) => tr.getAttribute("aria-hidden") !== "true" && tr.querySelectorAll("td").length > 1);
    const tds = dataTr.reduce((sum, tr) => sum + tr.querySelectorAll("td").length, 0);
    const colsPerRow = dataTr.length ? dataTr[0].querySelectorAll("td").length : 0;
    const outer = document.querySelector('[data-testid="table-preview-scroller"]');
    const outerOverflowsY = outer ? outer.scrollHeight > outer.clientHeight + 2 : false;
    return {
      hasTable: true,
      totalTbodyTr: allTr.length,
      mountedDataRows: dataTr.length,
      spacerRows: allTr.length - dataTr.length,
      mountedBodyCells: tds,
      mountedColsPerRow: colsPerRow,
      tableDomNodes: table.querySelectorAll("*").length,
      fullPageDomElements: document.querySelectorAll("*").length,
      outerScrollerOverflowsY: outerOverflowsY,
    };
  });
}

async function measureWorkspace(browser, distDir, fix, runs) {
  const b = {
    coldWallMs: [], cdpNodes: [], domElements: [], listeners: [],
    preGcHeapMB: [], postGcHeapMB: [], coldScriptMs: [], coldRecalcMs: [], coldLayoutMs: [],
    openMenuMs: [], closeEscapeMs: [], triggerIdentityOk: [], focusReturnedOk: [],
    typingWallMs: [], typingScriptMs: [], typingRecalcMs: [], typingLayoutMs: [],
    pageErrors: [],
  };
  const encCwd = encodeURIComponent(BENCH_CWD);
  for (let iter = 0; iter < runs + 1; iter += 1) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await attachBenchRoutes(page, distDir, fix);

    const t0 = performance.now();
    await page.goto(`http://bench.local/workspace/${encCwd}/session/${BENCH_SESSION_ID}`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("RNA-seq Pathway Analysis Run #1"));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const coldWallMs = performance.now() - t0;

    const mPre = await getMetrics(cdp);
    const domElements = await page.evaluate(() => document.querySelectorAll("*").length);
    await forceGc(cdp, 2);
    const mPost = await getMetrics(cdp);

    // Menu open/close + trigger identity + Escape focus restore
    const triggerSel = 'button[aria-label*="RNA-seq Pathway Analysis Run #1"]';
    await page.evaluate((sel) => {
      window.__savedTrigger = document.querySelector(sel);
    }, triggerSel);
    const tOpen0 = performance.now();
    await page.locator(triggerSel).first().click({ force: true });
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll('[role="menu"]')).some((m) => m.getBoundingClientRect().height > 0),
    );
    const openMenuMs = performance.now() - tOpen0;

    const tClose0 = performance.now();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() =>
      !Array.from(document.querySelectorAll('[role="menu"]')).some((m) => m.getBoundingClientRect().height > 0),
    );
    const closeEscapeMs = performance.now() - tClose0;
    const identity = await page.evaluate((sel) => {
      const nowBtn = document.querySelector(sel);
      return {
        sameTrigger: nowBtn === window.__savedTrigger,
        focusReturned: document.activeElement === nowBtn,
      };
    }, triggerSel);

    // Composer typing 40 chars
    let typing = null;
    const composer = page.locator("textarea").first();
    if ((await composer.count()) > 0) {
      await composer.click();
      const mT0 = await getMetrics(cdp);
      const tT0 = performance.now();
      await composer.type("Analyze differential gene expression now", { delay: 4 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      const dt = performance.now() - tT0;
      const mT1 = await getMetrics(cdp);
      typing = {
        wallMs: dt,
        scriptMs: mT1.scriptMs - mT0.scriptMs,
        recalcMs: mT1.recalcMs - mT0.recalcMs,
        layoutMs: mT1.layoutMs - mT0.layoutMs,
      };
    }

    if (iter >= 1) {
      b.coldWallMs.push(coldWallMs);
      b.cdpNodes.push(mPost.cdpNodes);
      b.domElements.push(domElements);
      b.listeners.push(mPost.listeners);
      b.preGcHeapMB.push(mPre.heapMB);
      b.postGcHeapMB.push(mPost.heapMB);
      b.coldScriptMs.push(mPre.scriptMs);
      b.coldRecalcMs.push(mPre.recalcMs);
      b.coldLayoutMs.push(mPre.layoutMs);
      b.openMenuMs.push(openMenuMs);
      b.closeEscapeMs.push(closeEscapeMs);
      b.triggerIdentityOk.push(identity.sameTrigger);
      b.focusReturnedOk.push(identity.focusReturned);
      if (typing) {
        b.typingWallMs.push(typing.wallMs);
        b.typingScriptMs.push(typing.scriptMs);
        b.typingRecalcMs.push(typing.recalcMs);
        b.typingLayoutMs.push(typing.layoutMs);
      }
      if (errs.length) b.pageErrors.push(...errs);
    }
    await context.close();
  }
  return {
    coldWallMs: summarize(b.coldWallMs),
    cdpNodes: summarize(b.cdpNodes, 0),
    domElements: summarize(b.domElements, 0),
    listenersPostGc: summarize(b.listeners, 0),
    preGcHeapMB: summarize(b.preGcHeapMB),
    postGcHeapMB: summarize(b.postGcHeapMB),
    coldScriptMs: summarize(b.coldScriptMs),
    coldRecalcMs: summarize(b.coldRecalcMs),
    coldLayoutMs: summarize(b.coldLayoutMs),
    openMenuMs: summarize(b.openMenuMs),
    closeEscapeMs: summarize(b.closeEscapeMs),
    typingWallMs: summarize(b.typingWallMs),
    typingScriptMs: summarize(b.typingScriptMs),
    typingRecalcMs: summarize(b.typingRecalcMs),
    typingLayoutMs: summarize(b.typingLayoutMs),
    functionalAssertions: {
      triggerIdentityPreservedAll: b.triggerIdentityOk.every(Boolean),
      focusReturnedToTriggerAll: b.focusReturnedOk.every(Boolean),
      pageErrorsCount: b.pageErrors.length,
    },
  };
}

async function measureFilesCsvE2E(browser, distDir, fix, runs) {
  const cold = { e2eMs: [], apiFetchMs: [], lazyChunkMs: [], scriptMs: [], recalcMs: [], layoutMs: [], otherPaintMs: [], cdpNodes: [], postGcHeapMB: [], dom: null };
  const warm = { e2eMs: [], apiFetchMs: [], scriptMs: [], recalcMs: [], layoutMs: [], otherPaintMs: [], dom: null };
  const encCwd = encodeURIComponent(BENCH_CWD);

  for (let iter = 0; iter < runs + 1; iter += 1) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await attachBenchRoutes(page, distDir, fix);

    await page.goto(`http://bench.local/workspace/${encCwd}/files`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("results.csv"));
    await page.evaluate(() => performance.clearResourceTimings());

    // Cold first CSV open (includes lazy TablePreview chunk load + fetch + parse + render + paint)
    const m0 = await getMetrics(cdp);
    const t0 = performance.now();
    await page.getByText("results.csv").first().click();
    await page.waitForFunction(() => document.querySelectorAll("table tbody tr").length > 0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const e2eCold = performance.now() - t0;
    const m1 = await getMetrics(cdp);
    const coldRes = await page.evaluate(() => {
      const entries = performance.getEntriesByType("resource");
      const api = entries.find((e) => e.name.includes("/api/files/results.csv"));
      const lazyJs = entries.filter((e) => e.name.endsWith(".js"));
      const lazyMs = lazyJs.reduce((max, e) => Math.max(max, e.duration), 0);
      return { apiFetchMs: api ? api.duration : 0, lazyChunkMs: lazyMs, lazyChunkCount: lazyJs.length };
    });
    const domCold = await inspectTableDom(page);
    await forceGc(cdp, 2);
    const mGc = await getMetrics(cdp);

    // Warm second CSV open (TablePreview chunk already loaded & cached!)
    await page.evaluate(() => performance.clearResourceTimings());
    const mW0 = await getMetrics(cdp);
    const tW0 = performance.now();
    await page.getByText("results_b.csv").first().click();
    await page.waitForFunction(() => (document.body.textContent ?? "").includes("ALTGENE_0"));
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const e2eWarm = performance.now() - tW0;
    const mW1 = await getMetrics(cdp);
    const warmRes = await page.evaluate(() => {
      const api = performance.getEntriesByType("resource").find((e) => e.name.includes("/api/files/results_b.csv"));
      return { apiFetchMs: api ? api.duration : 0 };
    });
    const domWarm = await inspectTableDom(page);

    if (iter >= 1) {
      const sc = m1.scriptMs - m0.scriptMs;
      const rc = m1.recalcMs - m0.recalcMs;
      const ly = m1.layoutMs - m0.layoutMs;
      cold.e2eMs.push(e2eCold);
      cold.apiFetchMs.push(coldRes.apiFetchMs);
      cold.lazyChunkMs.push(coldRes.lazyChunkMs);
      cold.scriptMs.push(sc);
      cold.recalcMs.push(rc);
      cold.layoutMs.push(ly);
      cold.otherPaintMs.push(Math.max(0, e2eCold - sc - rc - ly));
      cold.cdpNodes.push(mGc.cdpNodes);
      cold.postGcHeapMB.push(mGc.heapMB);
      cold.dom = domCold;

      const sw = mW1.scriptMs - mW0.scriptMs;
      const rw = mW1.recalcMs - mW0.recalcMs;
      const lw = mW1.layoutMs - mW0.layoutMs;
      warm.e2eMs.push(e2eWarm);
      warm.apiFetchMs.push(warmRes.apiFetchMs);
      warm.scriptMs.push(sw);
      warm.recalcMs.push(rw);
      warm.layoutMs.push(lw);
      warm.otherPaintMs.push(Math.max(0, e2eWarm - sw - rw - lw));
      warm.dom = domWarm;
    }
    await context.close();
  }
  return {
    coldFirstCsvOpen: {
      dom: cold.dom,
      e2eClickToPaintMs: summarize(cold.e2eMs),
      apiFetchMs: summarize(cold.apiFetchMs),
      lazyChunkMs: summarize(cold.lazyChunkMs),
      scriptDeltaMs: summarize(cold.scriptMs),
      recalcDeltaMs: summarize(cold.recalcMs),
      layoutDeltaMs: summarize(cold.layoutMs),
      ipcWaitAndPaintMs: summarize(cold.otherPaintMs),
      fullPageCdpNodesPostGc: summarize(cold.cdpNodes, 0),
      fullPagePostGcHeapMB: summarize(cold.postGcHeapMB),
    },
    warmSecondCsvOpen: {
      dom: warm.dom,
      e2eClickToPaintMs: summarize(warm.e2eMs),
      apiFetchMs: summarize(warm.apiFetchMs),
      scriptDeltaMs: summarize(warm.scriptMs),
      recalcDeltaMs: summarize(warm.recalcMs),
      layoutDeltaMs: summarize(warm.layoutMs),
      ipcWaitAndPaintMs: summarize(warm.otherPaintMs),
    },
  };
}

async function measureSimpleRoutes(browser, distDir, fix, runs) {
  const encCwd = encodeURIComponent(BENCH_CWD);
  const routes = [
    { id: "projects_40", url: "/" },
    { id: "runs_150", url: `/workspace/${encCwd}/runs` },
    { id: "memory_80", url: `/workspace/${encCwd}/memory` },
    { id: "settings", url: "/settings" },
  ];
  const out = {};
  for (const r of routes) {
    const b = { wallMs: [], cdpNodes: [], listeners: [], postGcHeapMB: [], scriptMs: [], recalcMs: [], layoutMs: [] };
    for (let iter = 0; iter < runs + 1; iter += 1) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      await attachBenchRoutes(page, distDir, fix);
      const t0 = performance.now();
      await page.goto(`http://bench.local${r.url}`, { waitUntil: "networkidle" });
      await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res))));
      const wallMs = performance.now() - t0;
      const mPre = await getMetrics(cdp);
      await forceGc(cdp, 2);
      const mPost = await getMetrics(cdp);
      if (iter >= 1) {
        b.wallMs.push(wallMs);
        b.cdpNodes.push(mPost.cdpNodes);
        b.listeners.push(mPost.listeners);
        b.postGcHeapMB.push(mPost.heapMB);
        b.scriptMs.push(mPre.scriptMs);
        b.recalcMs.push(mPre.recalcMs);
        b.layoutMs.push(mPre.layoutMs);
      }
      await context.close();
    }
    out[r.id] = {
      loadWallMs: summarize(b.wallMs),
      cdpNodesPostGc: summarize(b.cdpNodes, 0),
      listenersPostGc: summarize(b.listeners, 0),
      postGcHeapMB: summarize(b.postGcHeapMB),
      scriptMs: summarize(b.scriptMs),
      recalcMs: summarize(b.recalcMs),
      layoutMs: summarize(b.layoutMs),
    };
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const fix = makeBenchFixtures({ sessionCount: 120, csvRows: 500 });
const browser = await launchBrowser();
const browserVersion = browser.version();

const workspace = await measureWorkspace(browser, args.dist, fix, args.runs);
const filesCsv = await measureFilesCsvE2E(browser, args.dist, fix, args.runs);
const routes = await measureSimpleRoutes(browser, args.dist, fix, Math.min(args.runs, 5));

await browser.close();

const result = {
  scenario_id: "runtime_real_pages_e2e",
  variant: args.variant,
  browser: browserVersion,
  viewport: "1440x900",
  sampleCountPrimary: args.runs,
  environment: collectEnvironmentMeta(REPO_ROOT),
  workspace120Sessions: workspace,
  filesPage500x12CsvE2E: filesCsv,
  otherRoutes: routes,
};

const json = JSON.stringify(result, null, 2);
if (args.out) {
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, json);
}
console.log(json);
