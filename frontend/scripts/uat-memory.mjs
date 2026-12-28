import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "./browser-executable.mjs";

const frontend = process.env.PI_SCIENCE_FRONTEND_URL || "http://127.0.0.1:8787";
const backend = process.env.PI_SCIENCE_BACKEND_URL || frontend;
const token = process.env.PI_SCIENCE_INTERNAL_TOKEN;
const workspace = await mkdtemp(join(tmpdir(), "pi-science-memory-uat-"));
const cwd = encodeURIComponent(workspace);
const headers = token ? { "x-pi-science-internal-token": token } : {};
const ids = new Set();
let browser;

async function api(route, method = "GET", body) {
  const response = await fetch(
    backend + "/api/memory" + route + (route.includes("?") ? "&" : "?") + "cwd=" + cwd,
    {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
  return response.json();
}
const version = (record) => ({
  expectedRevision: record.revision,
  contentHash: record.contentHash,
});
const recordPath = (id) => "/records/" + id;
const card = (page, id) => page.locator(`article[data-memory-id="${id}"]`);
const button = (location, name) => location.getByRole("button", { name, exact: true });
const checkCount = (page, count) =>
  page.waitForFunction(
    (expected) => document.querySelectorAll("article[data-memory-id]").length === expected,
    count,
  );

try {
  await mkdir(join(workspace, ".pi-science"));
  await writeFile(join(workspace, "measurement.csv"), "condition,value\nA,12\nB,14\n");
  const finding = (
    await api("/records", "POST", {
      content: {
        scope: "project",
        kind: "finding",
        title: "Preliminary measurement",
        body: "This measurement is exploratory and requires independent replication.",
        evidenceLevel: "observed",
        sources: [{ kind: "file", locator: "measurement.csv" }],
      },
    })
  ).record;
  ids.add(finding.id);
  assert.equal(finding.status, "pending_review");

  browser = await chromium.launch({
    executablePath: await resolveBrowserExecutable(),
    headless: true,
    args: ["--no-sandbox"],
  });
  const desktop = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    extraHTTPHeaders: headers,
  });
  const page = await desktop.newPage();
  page.setDefaultTimeout(12000);
  const route = frontend + "/workspace/" + cwd + "/memory";
  await page.goto(route);
  await page.getByRole("heading", { name: "Research memory", exact: true }).waitFor();

  // The complete candidate is visible on the default list and needs one adoption click.
  const candidate = card(page, finding.id);
  await candidate.getByText(finding.body, { exact: true }).waitFor();
  await candidate.getByText("measurement.csv", { exact: true }).first().waitFor();
  await button(candidate, "Adopt").click();
  await button(candidate, "Adopt").waitFor({ state: "detached" });
  const adopted = (await api(recordPath(finding.id))).record;
  assert.equal(adopted.approvedContentHash, finding.contentHash);
  assert.equal(adopted.status, "active");

  // Create with only a body, then pin and edit in place.
  await button(page, "New memory").click();
  await page
    .getByRole("textbox", { name: "Body", exact: true })
    .fill("Use a colorblind plot palette.");
  const createdResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/memory/records",
  );
  await button(page, "Save").click();
  const created = (await (await createdResponse).json()).record;
  ids.add(created.id);
  assert.equal(created.title, "Use a colorblind plot palette.");
  assert.equal(created.scope, "project");
  const note = card(page, created.id);
  const pinResponse = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === "/api/memory" + recordPath(created.id));
  await button(note, "Pin").click();
  assert.equal((await pinResponse).ok(), true);
  await button(note, "Unpin").waitFor();
  assert.equal((await api(recordPath(created.id))).record.pinned, true);

  await button(note, "Use a colorblind plot palette.").click();
  const editor = page.getByRole("textbox", { name: "Body", exact: true });
  await editor.fill("Use the Okabe–Ito plot palette.");
  await editor.press("Control+Enter");
  await button(note, "Use the Okabe–Ito plot palette.").waitFor();

  const search = page.getByRole("searchbox", { name: "Search research memory" });
  await search.fill("Okabe");
  await checkCount(page, 1);
  await search.fill("");
  await checkCount(page, 2);

  // Bulk archive, undo, then restore from the archive view.
  await candidate.getByRole("checkbox").check();
  await note.getByRole("checkbox").check();
  await button(page, "Archive selected (2)").click();
  await checkCount(page, 0);
  await button(page, "Undo").click();
  await checkCount(page, 2);
  await button(note, "Archive").click();
  await note.waitFor({ state: "detached" });
  await button(page, "More actions").first().click();
  await page.getByRole("menuitem", { name: "Archived", exact: true }).click();
  await button(note, "Restore").click();
  await note.waitFor({ state: "detached" });
  await button(page, "All").click();
  await checkCount(page, 2);

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    locale: "zh-CN",
    extraHTTPHeaders: headers,
  });
  const phone = await mobile.newPage();
  phone.setDefaultTimeout(12000);
  await phone.goto(route);
  await phone.getByRole("heading", { name: "研究记忆", exact: true }).waitFor();
  await button(phone, "新建记忆").waitFor();
  await card(phone, created.id)
    .getByText("Use the Okabe–Ito plot palette.", { exact: true })
    .waitFor();
  await button(phone, "待审核 (0)").waitFor();
  assert.equal(
    await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  if (process.env.PI_SCIENCE_UAT_OUTPUT_DIR) {
    await mkdir(process.env.PI_SCIENCE_UAT_OUTPUT_DIR, { recursive: true });
    await page.screenshot({
      path: join(process.env.PI_SCIENCE_UAT_OUTPUT_DIR, "memory-desktop.png"),
    });
    await phone.screenshot({
      path: join(process.env.PI_SCIENCE_UAT_OUTPUT_DIR, "memory-mobile-zh.png"),
    });
  }

  // Deletion uses the card menu and a single confirmation.
  await button(note, "More actions").click();
  await page.getByRole("menuitem", { name: "Permanently delete", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await button(dialog, "Permanently delete").click();
  await note.waitFor({ state: "detached" });
  ids.delete(created.id);
  console.log("Memory UAT passed on desktop (English) and mobile (Simplified Chinese).");
} finally {
  await browser?.close();
  for (const id of ids) {
    const current = await api(recordPath(id)).catch(() => undefined);
    if (current?.record) await api(recordPath(id), "DELETE", version(current.record));
  }
  await rm(workspace, { recursive: true, force: true });
}
