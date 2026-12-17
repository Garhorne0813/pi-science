#!/usr/bin/env node
/** Repeatable live-app audit for the workbench UI/UX alignment work.
 * Usage:
 *   node frontend/scripts/workbench-ux-audit.mjs --out <dir> --label baseline \
 *     --url http://127.0.0.1:5180 --cwd <workspace-cwd> --board <board-id>
 * Writes metrics.json and screenshots under <dir>. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import AxeBuilder from "@axe-core/playwright";
import { resolveBrowserExecutable } from "./browser-executable.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((arg, i, all) =>
    arg.startsWith("--") ? [[arg.slice(2), all[i + 1]?.startsWith("--") ? "true" : all[i + 1] ?? "true"]] : [],
  ),
);
const baseUrl = (args.url || "http://127.0.0.1:5180").replace(/\/$/, "");
const cwd = args.cwd || process.env.PI_WORKBENCH_CWD || "";
const board = args.board || process.env.PI_WORKBENCH_BOARD || "";
const outDir = path.resolve(args.out || ".pi/workbench-ux/baseline");
const label = args.label || "audit";
const flags = Object.fromEntries(
  (args.flags || "").split(",").filter(Boolean).map((entry) => {
    const index = entry.indexOf("=");
    return [entry.slice(0, index), entry.slice(index + 1)];
  }),
);
await mkdir(outDir, { recursive: true });
const executablePath = await resolveBrowserExecutable();
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];

const measureShell = () => {
  const root = document.querySelector('[data-variant="workbench"]');
  if (!root) return { missing: true };
  const excluded = (el) => !!el.closest(".sl-root, .msp-plugin, .msp-sequence, [data-testid='table-preview-scroller']");
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
  };
  const accessibleName = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim();
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const text = labelledby.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ").trim();
      if (text) return text;
    }
    if (el.labels && el.labels.length) {
      const text = [...el.labels].map((label) => label.textContent || "").join(" ").replace(/\s+/g, " ").trim();
      if (text) return text;
    }
    return (el.textContent || el.getAttribute("title") || el.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim();
  };
  const top = [...document.querySelectorAll("fieldset")].find((f) => /Save|保存/.test(f.textContent || ""));
  const topFieldset = top || null;
  const shellControls = [...root.querySelectorAll("button,input,select,textarea")].filter((el) => !excluded(el) && visible(el));
  const directPanels = topFieldset?.parentElement?.querySelector(":scope > .grid");
  const sections = directPanels ? [...directPanels.querySelectorAll(":scope > section")] : [];
  const style = (el) => {
    if (!el) return null;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      height: Math.round(r.height),
      width: Math.round(r.width),
      fontSize: s.fontSize,
      lineHeight: s.lineHeight,
      padding: s.padding,
      borderRadius: s.borderRadius,
      borderColor: s.borderColor,
      backgroundColor: s.backgroundColor,
      color: s.color,
    };
  };
  const name = accessibleName;
  const topButtons = topFieldset ? [...topFieldset.querySelectorAll("button")] : [];
  const topInputs = topFieldset ? [...topFieldset.querySelectorAll("input,select")] : [];
  const panelHeaderButtons = sections.flatMap((s) => [...s.querySelectorAll(":scope > fieldset button")]);
  const unnamed = [...topButtons, ...topInputs, ...panelHeaderButtons].filter((el) => !name(el)).length;
  const rows = topFieldset
    ? [...new Set([...topFieldset.children].filter((c) => c.getBoundingClientRect().width > 0).map((c) => Math.round(c.getBoundingClientRect().top)))]
    : [];
  const msa = document.querySelector(".sl-root");
  const msaStage = document.querySelector(".sl-stage");
  const msaSection = msa?.closest("section");
  const zoomText = document.querySelector(".sl-zoom")?.textContent || "100";
  const zoomPct = parseFloat(zoomText.replace(/[^0-9.]/g, "")) || 100;
  const cellWidth = 14 * (zoomPct / 100);
  const rootRect = root.getBoundingClientRect();
  return {
    url: location.href,
    theme: document.documentElement.dataset.theme || "",
    lang: document.documentElement.lang || "",
    toolbarHeight: topFieldset ? Math.round(topFieldset.getBoundingClientRect().height) : null,
    toolbarRows: rows.length,
    toolbarOverflowX: topFieldset ? topFieldset.scrollWidth > topFieldset.clientWidth + 1 : null,
    rootOverflowX: root.scrollWidth > root.clientWidth + 1,
    root: { width: Math.round(rootRect.width), height: Math.round(rootRect.height) },
    shellControls: {
      total: shellControls.length,
      buttons: shellControls.filter((el) => el.tagName === "BUTTON").length,
      inputs: shellControls.filter((el) => el.tagName === "INPUT").length,
      selects: shellControls.filter((el) => el.tagName === "SELECT").length,
      textareas: shellControls.filter((el) => el.tagName === "TEXTAREA").length,
      unnamed,
      names: shellControls.map(name).filter(Boolean).slice(0, 60),
    },
    topButtons: topButtons.map((b) => ({ name: name(b), style: style(b), label: b.getAttribute("aria-label") || "", pressed: b.getAttribute("aria-pressed") })),
    topInputs: topInputs.map((b) => ({ name: name(b), style: style(b), tag: b.tagName.toLowerCase() })),
    panelHeaderCount: sections.length,
    panelHeaderButtons: panelHeaderButtons.length,
    panelHeaderStyle: style(sections[0]?.querySelector(":scope > fieldset")),
    msa: msaStage
      ? {
          panelWidth: msaSection ? Math.round(msaSection.getBoundingClientRect().width) : null,
          panelHeight: msaSection ? Math.round(msaSection.getBoundingClientRect().height) : null,
          stageWidth: Math.round(msaStage.getBoundingClientRect().width),
          stageHeight: Math.round(msaStage.getBoundingClientRect().height),
          visibleColumns: Math.floor(msaStage.getBoundingClientRect().width / cellWidth),
        }
      : null,
    modeControls: [...root.querySelectorAll("button,[role='combobox'],select")].filter((el) => !excluded(el) && visible(el) && /single|multi|单链|多链|Active chain|当前链/i.test(name(el))).map((el) => ({ tag: el.tagName.toLowerCase(), name: name(el), disabled: el.disabled || el.getAttribute("aria-disabled") === "true" })),
    hiddenModeControls: [...root.querySelectorAll("button")].filter((el) => !excluded(el) && !visible(el) && /single|multi|单链|多链/i.test(name(el))).length,
    settingsButton: topButtons.find((b) => /settings|设置/i.test(name(b)))
      ? { name: name(topButtons.find((b) => /settings|设置/i.test(name(b)))), style: style(topButtons.find((b) => /settings|设置/i.test(name(b)))) }
      : null,
    detailsButton: [...root.querySelectorAll("button")].find((b) => /^(Details|详情)$/.test(name(b)))
      ? { style: style([...root.querySelectorAll("button")].find((b) => /^(Details|详情)$/.test(name(b)))) }
      : null,
  };
};

const measureList = () => {
  const cards = [...document.querySelectorAll("a[href*='/workbench/']")];
  const style = (el) => {
    if (!el) return null;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { height: Math.round(r.height), fontSize: s.fontSize, padding: s.padding, borderRadius: s.borderRadius, borderColor: s.borderColor };
  };
  return {
    url: location.href,
    theme: document.documentElement.dataset.theme || "",
    lang: document.documentElement.lang || "",
    rootOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    cards: cards.length,
    cardStyle: style(cards[0]),
    headerTitle: document.querySelector("h1")?.textContent || "",
    rawAlerts: [...document.querySelectorAll("[role='alert'],[role='status']")].map((e) => e.textContent?.trim().slice(0, 80)),
    buttons: [...document.querySelectorAll("button")].map((b) => ({ name: (b.getAttribute("aria-label") || b.textContent || "").trim(), style: style(b) })).filter((b) => b.name),
  };
};

const capture = async (mode, width, height, theme, lang) => {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addInitScript(({ theme, lang, flags }) => {
    try {
      localStorage.setItem("pi-science.theme", JSON.stringify(theme));
      localStorage.setItem("pi-science.locale", JSON.stringify(lang));
      for (const [key, value] of Object.entries(flags)) localStorage.setItem(key, value);
    } catch {}
  }, { theme, lang, flags });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(mode + ":" + String(e.message).slice(0, 200)));
  const route = mode === "list"
    ? "/workspace/" + encodeURIComponent(cwd) + "/workbench"
    : "/workspace/" + encodeURIComponent(cwd) + "/workbench/" + board;
  await page.goto(baseUrl + route, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(mode === "list" ? 900 : 2200);
  if (mode === "board") {
    await page.waitForSelector('[data-variant="workbench"] section', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(800);
  }
  const key = [mode, width, theme, lang].join("-");
  const screenshotPath = path.join(outDir, label + "-" + key + ".png");
  await page.screenshot({ path: screenshotPath, fullPage: false });
  const data = mode === "list" ? await page.evaluate(measureList) : await page.evaluate(measureShell);
  let axe = null;
  try {
    const result = await new AxeBuilder({ page }).analyze();
    axe = {
      violations: result.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, targets: v.nodes.slice(0, 2).map((n) => n.target.join(" ")) })),
    };
  } catch (error) {
    axe = { error: String(error.message || error).slice(0, 200) };
  }
  let interactions = null;
  if (mode === "board" && width === 1440 && theme === "light" && lang === "en") {
    interactions = {};
    const top = page.locator("fieldset").filter({ hasText: /Save|保存/ }).first();
    const settingsButton = top.locator("button").filter({ hasText: /Settings|设置/ }).first();
    if (await settingsButton.count()) {
      const t0 = Date.now();
      await settingsButton.click().catch(() => {});
      await page.waitForTimeout(150);
      interactions.settingsClickMs = Date.now() - t0;
      interactions.settings = await page.evaluate(() => {
        const candidates = [...document.querySelectorAll('dialog, [role="dialog"]')];
        const dlg = candidates.find((el) => {
          if (el.tagName === "DIALOG") return el.open || el.matches(":popover-open");
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!dlg) return { open: false };
        const r = dlg.getBoundingClientRect();
        return {
          open: true,
          tag: dlg.tagName.toLowerCase(),
          role: dlg.getAttribute("role"),
          ariaModal: dlg.getAttribute("aria-modal"),
          ariaLabel: dlg.getAttribute("aria-label"),
          popoverOpen: dlg.tagName === "DIALOG" ? dlg.matches(":popover-open") : null,
          width: Math.round(r.width),
          height: Math.round(r.height),
          inputs: dlg.querySelectorAll("input").length,
          modeControls: [...dlg.querySelectorAll("button")].filter((b) => /single|multi|单链|多链/i.test(b.getAttribute("aria-label") || b.textContent || "")).length,
          hasClose: [...dlg.querySelectorAll("button")].some((b) => /close|关闭/i.test(b.getAttribute("aria-label") || b.textContent || "")),
        };
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
      interactions.settingsEscapeCloses = (await page.evaluate(() => [...document.querySelectorAll('dialog, [role="dialog"]')].filter((el) => (el.tagName === "DIALOG" ? el.open || el.matches(":popover-open") : el.getBoundingClientRect().width > 0)).length)) === 0;
      interactions.settingsFocusReturn = await page.evaluate(() => {
        const active = document.activeElement;
        return active ? (active.getAttribute("aria-label") || active.textContent || "").trim().slice(0, 40) : "";
      });
      await settingsButton.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(200);
      interactions.settingsKeyboardOpen = await page.evaluate(() => [...document.querySelectorAll('dialog, [role="dialog"]')].some((el) => (el.tagName === "DIALOG" ? el.open || el.matches(":popover-open") : el.getBoundingClientRect().width > 0)));
      await page.keyboard.press("Escape");
      await page.waitForTimeout(250);
    }
    await page.evaluate(() => {
      let m = document.querySelector(".sl-root");
      while (m && !m.__seqloomPanel) m = m.parentElement;
      m?.__seqloomPanel?.controller?.selectFromUser?.({ kind: "cell", origRow: 0, column: 24 });
    }).catch(() => {});
    await page.waitForTimeout(500);
    const details = page.locator('[data-variant="workbench"] section').first().getByRole("button", { name: /^(Details|详情)$/ });
    if (await details.count()) {
      await details.click({ force: true }).catch(() => {});
      await page.waitForTimeout(200);
      interactions.details = await page.evaluate(() => {
        const aside = document.querySelector('aside[aria-label="Site details"], aside[aria-label="位点详情"]');
        return aside ? { open: true, tag: aside.tagName.toLowerCase(), role: aside.getAttribute("role"), width: Math.round(aside.getBoundingClientRect().width), height: Math.round(aside.getBoundingClientRect().height) } : { open: false };
      });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(200);
      interactions.detailsEscapeCloses = (await page.locator('aside[aria-label="Site details"], aside[aria-label="位点详情"]').count()) === 0;
    }
  }
  await context.close();
  return { key, screenshot: path.relative(process.cwd(), screenshotPath), data, axe, interactions };
};

const results = {};
const cases = [
  ["list", 1440, 1000, "light", "en"],
  ["list", 1024, 768, "light", "en"],
  ["board", 1440, 1000, "light", "en"],
  ["board", 1440, 1000, "dark", "zh-Hans"],
  ["board", 1280, 900, "light", "en"],
  ["board", 1024, 768, "light", "en"],
];
for (const item of cases) results[item.join("-")] = await capture(...item);
await browser.close();
const output = { label, generatedAt: new Date().toISOString(), baseUrl, cwd, board, errors, results };
await writeFile(path.join(outDir, label + "-audit.json"), JSON.stringify(output, null, 2));
console.log(JSON.stringify({ out: path.join(outDir, label + "-audit.json"), errors, keys: Object.keys(results), board1440: results["board-1440-light-en"]?.data, boardAxe: results["board-1440-light-en"]?.axe, interactions: results["board-1440-light-en"]?.interactions, list1440: results["list-1440-light-en"]?.data }, null, 1));
