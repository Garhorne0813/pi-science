/** Inspector visual baselines: opening a workspace file from the sidebar and
 *  the markdown preview on the right side. */

import type { Page } from "@playwright/test";
import { expect, screenshot, test, waitForConversationSettled, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_LANDING_CWD } from "./fixtures/data.mjs";

async function chooseLayout(page: Page, name: "Focus file" | "Expand preview panel" | "Split preview") {
  await page.getByRole("button", { name: "Preview layout", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function openSidebarFile(page: import("@playwright/test").Page, testInfo: import("@playwright/test").TestInfo) {
  // The mobile project renders the collapsed rail without the file browser,
  // so the sidebar file-open flow is exercised on desktop/tablet/wide only.
  test.skip(testInfo.project.name === "mobile", "mobile rail hides the file browser");
  await page.goto(workspaceRoute(VISUAL_CWD));
  // The workspace root auto-navigates into the most recent session; the
  // thread must be fully settled before the sidebar interaction so the
  // captured baseline never shows a half-loaded conversation.
  await waitForConversationSettled(page);
  // Show the Context Panel's Files tab, then open the fixture file from its
  // embedded tree. Scoping to the panel element guarantees the click lands on
  // the real file browser row, not on the conversation's artifact strip
  // (which would render report.md without the panel being involved).
  await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
  const tree = page.getByRole("region", { name: "Workspace file tree" });
  await tree.getByRole("button", { name: "analysis", exact: true }).click();
  const fileRow = tree.getByRole("button", { name: "report.md" });
  await expect(fileRow).toBeVisible();
  await fileRow.click();
}

test("sidebar file opens the inspector with a markdown preview", async ({ page }, testInfo) => {
  await openSidebarFile(page, testInfo);
  await expect(page.getByRole("tabpanel").locator('[data-variant="file"]')).toBeVisible();
  await expect(page.getByText("Fold change report")).toBeVisible();
  // The composer stays usable with the inspector open — the same state the
  // former separate file-preview / with-composer tests both captured. They
  // were fully redundant (identical layout and assertions on the settled
  // thread), so they are merged here instead of keeping fake coverage.
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toBeVisible();
  await screenshot(page, "inspector-file-preview.png");
});

import { previewFiles } from "./fixtures/preview-files";

test("focus preserves the document and returns to the expanded workspace", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("desktop") && testInfo.project.name !== "wide", "focus is a desktop action");
  await openSidebarFile(page, testInfo);
  await expect(page.getByText("Fold change report")).toBeVisible();
  const viewport = page.getByRole("tabpanel").locator("[data-preview-viewport]");
  await viewport.dispatchEvent("wheel", { deltaY: -48, ctrlKey: true, cancelable: true });
  await chooseLayout(page, "Expand preview panel");
  await chooseLayout(page, "Focus file");
  const dialog = page.getByRole("dialog", { name: "report.md", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Zoom 110%" })).toHaveText("110%");
  const more = dialog.getByRole("button", { name: "More file actions" });
  await more.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Version history" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await screenshot(page, "inspector-document-focus.png");
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  const layout = page.getByRole("button", { name: "Preview layout" });
  await expect(layout).toBeFocused();
  await layout.click();
  await expect(page.getByRole("menuitem", { name: "Expand preview panel" })).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(layout).toBeFocused();
});

test("representative ordinary and scientific previews share responsive chrome", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "desktop-dark", "tablet"].includes(testInfo.project.name), "representative themes and narrow preview");
  await page.route("**/api/files**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
      const response = await route.fetch();
      const entries = await response.json();
      await route.fulfill({ response, json: [...entries, ...Object.keys(previewFiles).map((name) => ({ path: name, name, isDir: false, size: 512, modified: 1755268800000 }))] });
      return;
    }
    const path = decodeURIComponent(url.pathname.replace(/^\/api\/files\/(serve\/)?/, ""));
    const file = previewFiles[path];
    if (!file) { await route.continue(); return; }
    if (url.pathname.includes("/serve/")) {
      await route.fulfill({ contentType: file.mime ?? "application/octet-stream", body: file.data });
    } else {
      await route.fulfill({ json: { encoding: typeof file.data === "string" ? "utf8" : "base64", data: typeof file.data === "string" ? file.data : file.data.toString("base64") } });
    }
  });
  await page.goto(workspaceRoute(VISUAL_CWD));
  await waitForConversationSettled(page);
  await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
  const tree = page.getByRole("region", { name: "Workspace file tree" });
  for (const name of Object.keys(previewFiles)) {
    if (!(await tree.isVisible())) {
      await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
    }
    await tree.getByRole("button", { name, exact: true }).click();
    const panel = page.getByRole("tabpanel").filter({ has: page.locator('[data-variant="file"]') });
    await expect(panel).toBeVisible();
    if (name === "sample.pdb") await expect(panel.getByText(/\d+ atoms/)).toBeVisible();
    else if (name === "sample.stl") await expect(panel.getByText(/4 triangles/)).toBeVisible();
    else if (name === "sample.svg") await expect(panel.getByText("600 × 400 px")).toBeVisible();
    else if (name === "sample.fits") await expect(panel.getByText(/sample.fits · 32×32/)).toBeVisible();
    else if (name === "sample.bed") {
      await expect(panel.getByText(/2 features/)).toBeVisible();
      const genome = panel.locator("svg").last();
      await expect.poll(async () => genome.evaluate((svg) => Math.abs(svg.getBoundingClientRect().width - svg.closest('[role="tabpanel"]')!.getBoundingClientRect().width))).toBeLessThan(2);
    }
    else if (name === "sample.csv") await expect(panel.getByRole("cell", { name: "-2.5e-3" })).toBeVisible();
    else await expect(panel.getByText("# Fit the measurements")).toBeVisible();
    expect(await panel.locator('[style*="zoom"]').count()).toBe(0);
    await page.evaluate(() => document.fonts.ready);
    await expect(panel).toHaveScreenshot(`preview-${name.replace(".", "-")}.png`, { animations: "disabled" });
    if (testInfo.project.name !== "tablet" && ["sample.bed", "sample.stl", "sample.fits", "sample.pdb"].includes(name)) {
      const canvas = panel.locator("canvas, svg").last();
      await canvas.evaluate((element) => element.setAttribute("data-retained-view", "true"));
      await chooseLayout(page, "Focus file");
      const dialog = page.getByRole("dialog", { name, exact: true });
      await expect(dialog.locator('[data-retained-view="true"]')).toHaveCount(1);
      expect(await dialog.locator('[style*="zoom"]').count()).toBe(0);
      await page.keyboard.press("Escape");
      await expect(panel.locator('[data-retained-view="true"]')).toHaveCount(1);
    }
    if (testInfo.project.name === "tablet") await page.keyboard.press("Escape");
  }
});

test("mobile preview has one closable overlay without an extra focus layer", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "mobile overlay contract");
  await page.goto(workspaceRoute(VISUAL_CWD));
  await waitForConversationSettled(page);
  await page.getByRole("button", { name: /report\.md/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Open file previews" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Preview layout" })).not.toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close report.md" })).toBeVisible();
  await screenshot(page, "inspector-mobile-preview.png");
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
});

test("tab actions keep a hidden draft, preserve pins, and leave an open file tree", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "test the desktop tab and file tree together");
  const copies = Array.from({ length: 7 }, (_, index) => `sample-${index + 1}.txt`);
  await page.route("**/api/files**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
      const response = await route.fetch();
      await route.fulfill({ response, json: [
        ...await response.json(),
        ...copies.map((name) => ({ path: name, name, isDir: false, size: 12 })),
      ] });
    } else if (copies.includes(url.pathname.split("/").at(-1) ?? "")) {
      await route.fulfill({ json: { encoding: "utf8", data: "run output" } });
    } else {
      await route.continue();
    }
  });
  await openSidebarFile(page, testInfo);
  const tabs = page.getByRole("tablist", { name: "Open file previews" });
  const report = tabs.getByRole("tab", { name: "report.md", exact: true });
  await report.press("Shift+F10");
  await page.getByRole("menuitem", { name: "Pin tab", exact: true }).click();
  await expect(tabs.getByRole("tab", { name: "report.md (pinned)" })).toBeFocused();

  const tree = page.getByRole("region", { name: "Workspace file tree" });
  for (const filename of copies) await tree.getByRole("button", { name: filename, exact: true }).click();
  const files = page.getByRole("button", { name: "Files 8", exact: true });
  await files.press("Enter");
  const list = page.getByRole("dialog", { name: "Open files", exact: true });
  await expect(list.getByRole("searchbox")).toBeFocused();
  await screenshot(page, "inspector-open-files.png");
  await list.getByRole("searchbox").fill("sample-3");
  await list.getByRole("button", { name: "sample-3.txt", exact: true }).click();
  await expect(tabs.getByRole("tab", { name: "sample-3.txt", selected: true })).toBeVisible();
  const textViewport = page.getByRole("tabpanel").locator("[data-preview-viewport]");
  await expect(textViewport).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(textViewport.locator("div:has(> pre > code)")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

  await page.getByRole("button", { name: "Edit file", exact: true }).click();
  const draft = page.getByRole("textbox", { name: "Edit sample-3.txt" });
  await draft.fill("draft retained when hidden");
  await page.getByRole("button", { name: "Hide preview panel" }).click();
  await expect(draft).toBeHidden();
  await page.getByRole("button", { name: "Show preview panel" }).click();
  await expect(draft).toHaveValue("draft retained when hidden");

  await files.click();
  await list.getByRole("button", { name: "Close other tabs", exact: true }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  await expect(draft).toHaveValue("draft retained when hidden");
  await page.getByRole("button", { name: "Files 2", exact: true }).click();
  await list.getByRole("button", { name: "Close all tabs", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Unsaved changes" });
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(tabs.getByRole("tab")).toHaveCount(2);

  await page.getByRole("button", { name: "Files 2", exact: true }).click();
  await list.getByRole("button", { name: "Close all tabs", exact: true }).click();
  await confirm.getByRole("button", { name: "Discard changes" }).click();
  await expect(tabs).toHaveCount(0);
  await expect(tree).toBeVisible();
});

test("workspace switching waits for the preview draft confirmation", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "exercise the workspace picker once");
  await page.route("**/api/workspaces", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: [...await response.json(), {
      name: "Second workspace", path: VISUAL_LANDING_CWD, last_modified: "2026-08-15T10:00:00Z",
    }] });
  });
  await openSidebarFile(page, testInfo);
  const originalUrl = page.url();
  await page.getByRole("button", { name: "Edit file", exact: true }).click();
  const draft = page.getByRole("textbox", { name: "Edit report.md" });
  await draft.fill("Draft from workspace A");

  const switchWorkspace = async () => {
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    await page.getByRole("menuitem", { name: "Second workspace", exact: true }).click();
  };
  const dialog = page.getByRole("dialog", { name: "Unsaved changes" });
  await switchWorkspace();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(originalUrl);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(draft).toHaveValue("Draft from workspace A");
  await expect(page).toHaveURL(originalUrl);

  await switchWorkspace();
  await dialog.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(workspaceRoute(VISUAL_LANDING_CWD)));
  await expect(page.getByRole("tab", { name: "report.md", exact: true })).toHaveCount(0);
});

test("Chinese toolbar responds to pane width with a left preview and right file tree", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "exercise both container breakpoints with a resized desktop preview");
  await page.addInitScript(() => {
    localStorage.setItem("pi-science.locale", JSON.stringify("zh-Hans"));
    localStorage.setItem("pi-science.layout.previewPaneSide", JSON.stringify("left"));
    localStorage.setItem("pi-science.layout.previewFileTreeSide", JSON.stringify("right"));
    localStorage.setItem("pi-science.inspector.ratio", "0.3");
  });
  await page.goto(workspaceRoute(VISUAL_CWD));
  await page.getByRole("button", { name: /report\.md/ }).first().click();
  const panel = page.getByRole("tabpanel");
  const toolbar = panel.getByRole("banner");
  await expect(panel.getByText("Fold change report")).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "预览", exact: true })).toHaveAttribute("aria-haspopup", "menu");
  expect((await panel.boundingBox())!.x).toBeLessThan((await page.locator("#main-content").boundingBox())!.x);
  await toolbar.getByRole("button", { name: "更多文件操作" }).click();
  await expect(page.getByRole("menuitem", { name: "放大", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toolbar.getByRole("button", { name: "更多文件操作" })).toBeFocused();

  await page.getByRole("button", { name: "预览布局" }).click();
  await page.getByRole("menuitem", { name: "扩展预览栏" }).click();
  const treeToggle = page.getByRole("button", { name: "显示文件树" });
  if (await treeToggle.isVisible()) await treeToggle.click();
  const tree = page.getByRole("region", { name: "工作区文件树" });
  await expect(tree).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "预览", exact: true })).toHaveAttribute("aria-pressed", "true");
  const treeBox = (await tree.boundingBox())!;
  const tabBarBox = (await page.locator(".preview-tab-bar").boundingBox())!;
  expect(treeBox.x).toBeGreaterThan((await panel.boundingBox())!.x);
  expect(treeBox.y).toBeCloseTo(tabBarBox.y);
  expect(await toolbar.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test.describe("touch input", () => {
  test.use({ hasTouch: true });

  test("opens bulk tab actions from the files button on mobile", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "exercise the touch preview overlay");
    await page.goto(workspaceRoute(VISUAL_CWD));
    await waitForConversationSettled(page);
    await page.getByRole("button", { name: /report\.md/ }).first().tap();
    const preview = page.getByRole("dialog", { name: "Open file previews", exact: true });
    const treeShow = preview.getByRole("button", { name: "Show file tree" });
    const tabBar = preview.locator(".preview-tab-bar");
    const tabBarBox = (await tabBar.boundingBox())!;
    const toggleBox = (await treeShow.boundingBox())!;
    expect(toggleBox.height).toBeGreaterThanOrEqual(44);
    expect(toggleBox.y).toBeGreaterThanOrEqual(tabBarBox.y);
    expect(toggleBox.y + toggleBox.height).toBeLessThanOrEqual(tabBarBox.y + tabBarBox.height);
    await treeShow.tap();
    const tree = preview.getByRole("region", { name: "Workspace file tree" });
    await expect(tree).toBeVisible();
    expect((await tree.boundingBox())!.y).toBeCloseTo(tabBarBox.y + tabBarBox.height);
    await tree.getByRole("button", { name: "README.md", exact: true }).tap();
    const files = preview.getByRole("button", { name: "Files 2", exact: true });
    expect((await files.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await files.tap();
    const closeOthers = page.getByRole("button", { name: "Close other tabs", exact: true });
    await closeOthers.tap();
    await expect(preview.getByRole("tab")).toHaveCount(1);
    await expect(preview.getByRole("tab", { name: "README.md", selected: true })).toBeVisible();
  });
});

function pdfFocusFixture() {
  const stream = "BT /F1 20 Tf 30 160 Td (PDF focus test) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdf;
}

test("iframe keyboard navigation contains focus and prioritizes native dialogs", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "browsing-context keyboard regression");
  const files = {
    "focus.html": { mime: "text/html", data: '<!doctype html><html><body><input aria-label="Embedded input"><button onclick="document.querySelector(\'dialog\').showModal()">Open embedded dialog</button><dialog><input aria-label="Dialog input"><button onclick="this.closest(\'dialog\').close()">Close dialog</button></dialog></body></html>' },
    "focus.pdf": { mime: "application/pdf", data: pdfFocusFixture() },
  };
  await page.route("**/api/files**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
      const response = await route.fetch();
      await route.fulfill({ response, json: [...await response.json(), ...Object.keys(files).map((name) => ({ path: name, name, isDir: false, size: 1024, modified: 1755268800000 }))] });
      return;
    }
    const name = url.pathname.replace(/^\/api\/files\/(serve\/)?/, "") as keyof typeof files;
    const file = files[name];
    if (!file) { await route.continue(); return; }
    if (url.pathname.includes("/serve/")) await route.fulfill({ contentType: file.mime, body: file.data });
    else await route.fulfill({ json: { encoding: "utf8", data: file.data } });
  });
  await page.goto(workspaceRoute(VISUAL_CWD));
  await waitForConversationSettled(page);
  await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
  const tree = page.getByRole("region", { name: "Workspace file tree" });
  await tree.getByRole("button", { name: "focus.html", exact: true }).click();
  await chooseLayout(page, "Focus file");
  const htmlDialog = page.getByRole("dialog", { name: "focus.html", exact: true });
  const embeddedInput = htmlDialog.frameLocator("iframe").getByRole("textbox", { name: "Embedded input" });
  // Enter the frame through the modal's normal Tab order, without clicking
  // or programmatically focusing anything in the embedded document.
  for (let i = 0; i < 12 && !await embeddedInput.evaluate((input) => input.ownerDocument.hasFocus() && input.ownerDocument.activeElement === input); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(embeddedInput).toBeFocused();
  const insideFocus = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"][aria-modal="true"]'));
  // Walk out of the last frame control and wrap into the parent's toolbar.
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press("Tab");
    expect(await insideFocus()).toBe(true);
  }
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press("Shift+Tab");
    expect(await insideFocus()).toBe(true);
  }
  const openDialog = htmlDialog.frameLocator("iframe").getByRole("button", { name: "Open embedded dialog" });
  for (let i = 0; i < 12 && !await openDialog.evaluate((button) => button.ownerDocument.hasFocus() && button.ownerDocument.activeElement === button); i++) await page.keyboard.press("Tab");
  await expect(openDialog).toBeFocused();
  await page.keyboard.press("Enter");
  const nativeDialog = htmlDialog.frameLocator("iframe").locator("dialog");
  await expect(nativeDialog).toBeVisible();
  await expect(htmlDialog.frameLocator("iframe").getByRole("textbox", { name: "Dialog input" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(nativeDialog).not.toBeVisible();
  await expect(htmlDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(htmlDialog).not.toBeVisible();
  await expect(page.getByRole("button", { name: "Preview layout", exact: true })).toBeFocused();

  await tree.getByRole("button", { name: "focus.pdf", exact: true }).click();
  await expect(page.getByRole("tab", { name: "focus.pdf", selected: true })).toBeVisible();
  await chooseLayout(page, "Focus file");
  const pdfDialog = page.getByRole("dialog", { name: "focus.pdf", exact: true });
  await expect(pdfDialog.getByRole("note")).toContainText("browser PDF viewer may handle Esc itself");
  // Tab from the dialog through the toolbar into the PDF browsing context.
  const pdfFrameFocused = () => pdfDialog.locator("iframe").evaluate((frame) => frame.ownerDocument.activeElement === frame);
  for (let i = 0; i < 12 && !await pdfFrameFocused(); i++) await page.keyboard.press("Tab");
  await expect.poll(() => pdfDialog.locator("iframe").evaluate((frame) => frame.ownerDocument.activeElement === frame)).toBe(true);
  // The guest PDF renderer owns its internal controls. Verify our keyboard
  // entry and native background isolation without rewriting that UI.
  expect(await page.locator("#main-content").evaluate((main) => !!main.closest("[inert]"))).toBe(true);
  // Chromium owns PDF keyboard handling; exercise the guaranteed parent exit.
  const exit = pdfDialog.getByRole("button", { name: "Exit focus", exact: true });
  await expect(exit).toBeVisible();
  await exit.click();
  await expect(pdfDialog).not.toBeVisible();
  await expect(page.getByRole("button", { name: "Preview layout", exact: true })).toBeFocused();
});

for (const newConversation of [false, true]) {
  test(`ask about an image region from the preview in ${newConversation ? "a new" : "an existing"} conversation`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-light", "exercise pointer capture and canvas encoding once");
    const file = previewFiles["sample.svg"];
    let uploaded: Buffer = Buffer.alloc(0);
    let uploadCount = 0;
    const prompts: Array<{ message: string; client_message_id: string }> = [];
    await page.route("**/api/sessions/*/prompts?*", async (route) => {
      const prompt = route.request().postDataJSON();
      prompts.push(prompt);
      if (prompts.length === 1) {
        return route.fulfill({ status: 400, json: { status: "rejected", error: "Please retry" } });
      }
      return route.fulfill({ json: { status: "persisted", client_message_id: prompt.client_message_id } });
    });
    await page.route("**/api/files**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/files/upload") {
        uploadCount++;
        const body = route.request().postDataBuffer()!;
        const start = body.indexOf(Buffer.from([137, 80, 78, 71]));
        const end = body.indexOf("IEND", start);
        expect(start).toBeGreaterThan(0);
        expect(end).toBeGreaterThan(start);
        uploaded = body.subarray(start, end + 8);
        return route.fulfill({ json: { ok: true, path: url.searchParams.get("path") } });
      }
      if (url.pathname.startsWith("/api/files/serve/image-regions/"))
        return route.fulfill({ contentType: "image/png", body: uploaded });
      if (url.pathname === "/api/files/serve/sample.svg")
        return route.fulfill({ contentType: file.mime, body: file.data });
      if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
        const response = await route.fetch();
        return route.fulfill({ response, json: [...await response.json(), { path: "sample.svg", name: "sample.svg", isDir: false, size: 512 }] });
      }
      return route.continue();
    });
    const cwd = newConversation ? VISUAL_LANDING_CWD : VISUAL_CWD;
    await page.goto(workspaceRoute(cwd));
    if (!newConversation) await waitForConversationSettled(page);
    const initialPath = new URL(page.url()).pathname;
    const input = page.getByRole("combobox", { name: "Message", exact: true });
    await input.fill("Keep this chat draft");
    const sidebar = page.locator("#workspace-context-panel");
    await sidebar.getByRole("button", { name: "Files", exact: true }).click();
    await page.getByRole("region", { name: "Workspace file tree" }).getByRole("button", { name: "sample.svg", exact: true }).click();
    await chooseLayout(page, "Expand preview panel");
    const image = page.getByRole("img", { name: "sample.svg", exact: true });
    await page.getByRole("button", { name: "Select image region" }).click();
    const box = (await image.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
    await page.mouse.up();
    const regionForm = page.getByRole("form", { name: "Ask about region" });
    const regionInput = regionForm.getByRole("textbox", { name: "Ask about region" });
    await expect(regionInput).toBeVisible();
    expect(uploaded.length).toBe(0);
    await regionInput.fill("What is shown in this region?");
    const region = (await regionForm.boundingBox())!;
    expect(region.y).toBeGreaterThan(box.y + box.height * 0.75);
    const send = regionForm.getByRole("button", { name: "Send message" });
    await send.click();
    await expect(page.getByText("Could not send the question. Check the conversation and try again.")).toBeVisible();
    await expect(regionInput).toHaveValue("What is shown in this region?");
    await send.click();
    await expect(regionForm).toBeHidden();
    await expect(page).toHaveURL(new RegExp(newConversation ? "/session/visual-created-session$" : initialPath + "$"));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toEqual(prompts[0]);
    expect(prompts[0].message).toContain("What is shown in this region?");
    expect(prompts[0].message).toContain("inspect the lower crop first and use it as the primary visual evidence");
    expect(prompts[0].message).toContain("image-regions/");
    expect(prompts[0].message).toContain("sample.svg [x=");
    expect(uploadCount).toBe(1);
    expect(uploaded.readUInt32BE(16)).toBe(600);
    expect(uploaded.readUInt32BE(20)).toBeGreaterThan(600);
    await expect(input).toHaveValue("Keep this chat draft");
    await expect(image).toBeVisible();
    const attachment = page.getByRole("button", { name: "Open image region", exact: true });
    await expect(attachment).toBeVisible();
    await expect(attachment).toHaveText("");
    await attachment.click();
    const snapshot = page.getByRole("img", { name: /^[a-f0-9-]{36}\.png$/ });
    await expect(snapshot).toBeVisible();
    await expect.poll(() => snapshot.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(600);
  });
}
