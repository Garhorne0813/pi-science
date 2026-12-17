#!/usr/bin/env node
/** Live-app linkage mode check for a homodimer workbench board.
 * Usage: node frontend/scripts/workbench-modes-check.mjs --out <dir> \
 *   --url http://127.0.0.1:5180 --cwd <cwd> --board <board-id> */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "./browser-executable.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((arg, i, all) =>
    arg.startsWith("--") ? [[arg.slice(2), all[i + 1]?.startsWith("--") ? "true" : all[i + 1] ?? "true"]] : [],
  ),
);
const baseUrl = (args.url || "http://127.0.0.1:5180").replace(/\/$/, "");
const cwd = args.cwd || process.env.PI_WORKBENCH_CWD || "";
const boardId = args.board || process.env.PI_WORKBENCH_BOARD || "";
const outDir = path.resolve(args.out || ".pi/workbench-ux");
await mkdir(outDir, { recursive: true });
const executablePath = await resolveBrowserExecutable();
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
await context.addInitScript(() => {
  try {
    localStorage.setItem("wbTrace", "1");
    localStorage.setItem("pi-science.locale", JSON.stringify("en"));
    localStorage.setItem("pi-science.theme", JSON.stringify("light"));
  } catch {}
  window.__wbTrace = [];
  window.addEventListener("pi-wb-trace", (event) => window.__wbTrace.push(event.detail));
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(String(error.message).slice(0, 300)));
await page.goto(baseUrl + "/workspace/" + encodeURIComponent(cwd) + "/workbench/" + boardId, {
  waitUntil: "domcontentloaded",
});
await page.waitForTimeout(1500);
await page.waitForFunction(
  () => {
    let m = document.querySelector(".sl-root");
    while (m && !m.__seqloomPanel) m = m.parentElement;
    return !!m?.__seqloomPanel?.controller?.model;
  },
  null,
  { timeout: 30000 },
);
await page.waitForFunction(
  () => {
    let el = document.querySelector(".msp-plugin");
    while (el && !el.__molstarPlugin) el = el.parentElement;
    const plugin = el?.__molstarPlugin;
    return !!plugin?.managers.structure.hierarchy.current.structures[0]?.cell.obj?.data;
  },
  null,
  { timeout: 30000 },
);
await page.waitForTimeout(500);

const snapshot = () =>
  page.evaluate(() => {
    let el = document.querySelector(".msp-plugin");
    while (el && !el.__molstarPlugin) el = el.parentElement;
    const plugin = el.__molstarPlugin;
    const root = document.querySelector('[data-variant="workbench"]');
    const top = [...document.querySelectorAll("fieldset")].find((f) =>
      /Save|保存/.test(f.textContent || ""),
    );
    const chainButton = [...root.querySelectorAll("button")].find((b) =>
      (b.getAttribute("aria-label") || "").startsWith("Active chain") ||
      (b.getAttribute("aria-label") || "").startsWith("当前链"),
    );
    const footerButton = [...root.querySelectorAll("button")].find((b) =>
      /^(Details|详情)$/.test((b.textContent || "").trim()),
    );
    const buttons = [...root.querySelectorAll("button")].map((b) => ({
      name: (b.getAttribute("aria-label") || b.textContent || "").trim(),
      pressed: b.getAttribute("aria-pressed"),
      disabled: b.disabled || b.getAttribute("aria-disabled") === "true",
    }));
    const single = buttons.find((b) => /^(Single chain|单链)$/.test(b.name));
    const multi = buttons.find((b) => /^(Multi-chain|多链)$/.test(b.name));
    const cam = plugin.canvas3d?.camera.getSnapshot();
    const structure = plugin.managers.structure.hierarchy.current.structures[0]?.cell.obj?.data;
    return {
      structureAtoms: structure?.elementCount ?? 0,
      mode: single?.pressed === "true" ? "single" : multi?.pressed === "true" ? "multi" : null,
      multiDisabled: multi?.disabled ?? null,
      chain: chainButton?.getAttribute("aria-label") || null,
      footer: footerButton?.parentElement?.querySelector("span")?.textContent?.trim() || "",
      selectionAtoms: plugin.managers.structure.selection.elementCount(),
      statuses: [...document.querySelectorAll('[data-variant="workbench"] section > fieldset')].map(
        (fieldset) => {
          const status = fieldset.querySelector('[role="status"]');
          const reason = status?.nextElementSibling;
          return {
            status: status?.textContent || "",
            reason: reason && !reason.matches("button") ? reason.textContent.trim() : "",
          };
        },
      ),
      camera: cam ? { target: cam.target, radius: cam.radius } : null,
      toolbarHeight: top ? Math.round(top.getBoundingClientRect().height) : null,
      rootOverflowX: root.scrollWidth > root.clientWidth + 1,
      modeInToolbar: !!(single && root.querySelector("fieldset")?.contains(chainButton || top)),
      visibleButtons: buttons.filter((b) => /Single chain|Multi-chain|Active chain/.test(b.name)),
      trace: window.__wbTrace
        .filter((item) => item.tool === "mol" && item.kind === "receive")
        .slice(-2),
    };
  });

const out = { checks: [], states: {}, errors };
const check = (name, fn) => {
  try {
    fn();
    out.checks.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    out.checks.push({ name, ok: false, error: String(error.message || error).slice(0, 400) });
    console.log("FAIL", name, "-", String(error.message || error).slice(0, 250));
  }
};

const initial = await snapshot();
out.states.initial = initial;
check("1LVM defaults to multi-chain with toolbar controls and no overflow", () => {
  if (initial.structureAtoms !== 4324) throw new Error("structure atoms " + initial.structureAtoms);
  if (initial.mode !== "multi") throw new Error("mode " + initial.mode);
  if (initial.multiDisabled !== false) throw new Error("multi disabled");
  if (initial.toolbarHeight !== 28 || initial.rootOverflowX) throw new Error("toolbar/layout");
});

await page.locator('[data-testid="table-preview-scroller"] button').filter({ hasText: "S219D" }).first().click();
await page.waitForTimeout(700);
const multi = await snapshot();
out.states.multi = multi;
check("multi-chain selects both A/B copies and lists both footer copies", () => {
  if (multi.selectionAtoms !== 16) throw new Error("atoms " + multi.selectionAtoms);
  if (!/auth A:219\/B:219/.test(multi.footer)) throw new Error("footer " + multi.footer);
  if (!/label A:227\/B:227/.test(multi.footer)) throw new Error("labels " + multi.footer);
});

await page.getByRole("button", { name: "Single chain", exact: true }).click();
await page.waitForTimeout(500);
const singleA = await snapshot();
out.states.singleA = singleA;
check("single-chain keeps full structure but selects only active chain A", () => {
  if (singleA.structureAtoms !== 4324) throw new Error("structure atoms " + singleA.structureAtoms);
  if (singleA.mode !== "single" || singleA.selectionAtoms !== 8) throw new Error("atoms " + singleA.selectionAtoms);
  if (!/auth A:219 ·/.test(singleA.footer) || /B:219/.test(singleA.footer)) throw new Error("footer " + singleA.footer);
  if (!/Chain A/.test(singleA.chain || "")) throw new Error("chain " + singleA.chain);
});

await page.locator('[data-variant="workbench"] section').first().getByRole("button", { name: /^(Details|详情)$/ }).click({ force: true });
await page.waitForTimeout(150);
const singleDrawer = await page.evaluate(() => {
  const aside = document.querySelector('aside[aria-label="Site details"], aside[aria-label="位点详情"]');
  return (aside?.innerText || "").split(String.fromCharCode(10)).join(" | ");
});
out.states.singleDrawer = singleDrawer;
check("single-chain details list only the active chain copy", () => {
  if (!singleDrawer.includes("A:219") || singleDrawer.includes("B:219"))
    throw new Error("drawer " + singleDrawer.slice(0, 200));
});
await page.keyboard.press("Escape");
await page.waitForTimeout(150);
await page.locator('[data-variant="workbench"] button[aria-label^="Active chain"]').first().click();
await page.waitForTimeout(200);
await page.getByRole("menuitemradio").filter({ hasText: /Chain B/ }).first().click();
await page.waitForTimeout(500);
const singleB = await snapshot();
out.states.singleB = singleB;
check("chain switch to B keeps selection on B copy and updates footer", () => {
  if (singleB.selectionAtoms !== 8) throw new Error("atoms " + singleB.selectionAtoms);
  if (!/auth B:219 ·/.test(singleB.footer) || /A:219/.test(singleB.footer)) throw new Error("footer " + singleB.footer);
  if (!/Chain B/.test(singleB.chain || "")) throw new Error("chain " + singleB.chain);
});

await page.evaluate(() => {
  let m = document.querySelector(".sl-root");
  while (m && !m.__seqloomPanel) m = m.parentElement;
  m.__seqloomPanel.controller.selectFromUser({ kind: "cell", origRow: 0, column: 3 });
});
await page.waitForTimeout(400);
const chainBUnmapped = await snapshot();
out.states.chainBUnmapped = chainBUnmapped;
check("reference site absent on active chain shows explicit reason", () => {
  if (chainBUnmapped.selectionAtoms !== 0) throw new Error("atoms " + chainBUnmapped.selectionAtoms);
  if (!chainBUnmapped.statuses.some((s) => s.status === "Unmapped" && /on chain B|chain B/.test(s.reason)))
    throw new Error("statuses " + JSON.stringify(chainBUnmapped.statuses));
});

// Selecting chain A again and clicking B in the structure auto-switches to B in single mode.
await page.locator('[data-variant="workbench"] button[aria-label^="Active chain"]').first().click();
await page.waitForTimeout(150);
await page.getByRole("menuitemradio").filter({ hasText: /Chain A/ }).first().click();
await page.waitForTimeout(300);
await page.evaluate(() => {
  const entity = [...document.querySelectorAll(".msp-sequence select")].find((s) =>
    (s.getAttribute("title") || "").startsWith("[Entity]"),
  );
  if (!entity) return;
  const option = [...entity.options].find((o) => o.value === "0|2");
  if (!option) return;
  entity.value = option.value;
  entity.dispatchEvent(new Event("change", { bubbles: true }));
});
await page.waitForTimeout(500);
const hasSeq = await page.locator('.msp-sequence [data-seqid="226"]').count();
if (hasSeq) {
  await page.locator('.msp-sequence [data-seqid="226"]').first().click();
  await page.waitForTimeout(600);
}
const autoSwitch = await snapshot();
out.states.autoSwitch = autoSwitch;
check("clicking B residue in single-chain mode auto-switches active chain", () => {
  if (!hasSeq) throw new Error("sequence panel B residue unavailable");
  if (autoSwitch.selectionAtoms !== 8) throw new Error("atoms " + autoSwitch.selectionAtoms);
  if (!/Chain B/.test(autoSwitch.chain || "")) throw new Error("chain " + autoSwitch.chain);
  if (!/auth B:219/.test(autoSwitch.footer)) throw new Error("footer " + autoSwitch.footer);
});

await page.getByRole("button", { name: "Multi-chain", exact: true }).click();
await page.waitForTimeout(500);
const backMulti = await snapshot();
out.states.backMulti = backMulti;
check("returning to multi-chain restores both copies and full footer", () => {
  if (backMulti.selectionAtoms !== 16) throw new Error("atoms " + backMulti.selectionAtoms);
  if (!/auth A:219\/B:219/.test(backMulti.footer)) throw new Error("footer " + backMulti.footer);
});
check("no page errors", () => {
  if (errors.length) throw new Error(errors.join("; "));
});

await browser.close();
out.ok = out.checks.every((c) => c.ok);
await writeFile(path.join(outDir, "modes-check.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ ok: out.ok, passed: out.checks.filter((c) => c.ok).length, total: out.checks.length }));
if (!out.ok) process.exit(1);
