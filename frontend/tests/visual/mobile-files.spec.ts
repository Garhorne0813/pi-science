import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD } from "./fixtures/data.mjs";
import { previewFiles } from "./fixtures/preview-files";

test.describe("touch file actions", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("scientific file offers fallback, copy, download and conversation reference", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    const filename = "structure.pdb";
    const viewerRequests: string[] = [];
    page.on("request", request => {
      if (/MoleculeView-|molstar-|vendor-three|vendor-openchemlib/.test(request.url())) viewerRequests.push(request.url());
    });
    await page.route("**/api/files**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
        await route.fulfill({ json: [{ path: filename, name: filename, isDir: false, size: 16 }] });
      } else if (url.pathname.includes("/serve/") && url.pathname.endsWith(filename)) {
        await route.fulfill({ contentType: "application/octet-stream", body: "ATOM fixture" });
      } else await route.continue();
    });
    await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
    const main = page.locator("#main-content");
    const row = main.getByRole("button", { name: filename, exact: true });
    await expect(row).toBeVisible();
    const actions = main.getByRole("button", { name: `More actions: ${filename}` });
    await actions.click();
    const menu = page.getByRole("menu", { name: filename });
    await expect(menu.getByRole("menuitem", { name: "Copy path", exact: true })).toBeVisible();
    await menu.getByRole("menuitem", { name: "Copy path", exact: true }).click();
    await expect(page.getByText("Copied", { exact: false }).first()).toBeVisible();
    await actions.click();
    const download = page.waitForEvent("download");
    await menu.getByRole("menuitem", { name: "Download", exact: true }).click();
    expect((await download).suggestedFilename()).toBe(filename);
    await actions.click();
    await menu.getByRole("menuitem", { name: "Reference file", exact: true }).click();
    await expect(main.getByText(/1 referenced item/).first()).toBeVisible();
    await row.click();
    const dialog = page.getByRole("dialog", { name: "Open file previews" });
    await expect(dialog.getByText(/Preview is available on desktop/)).toBeVisible();
    expect(viewerRequests).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await main.getByRole("link", { name: "Return to conversation" }).click();
    await expect(page.getByLabel(`Remove reference ${filename}`)).toBeVisible();
  });
});

test.describe("mobile composer", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("long drafts and attachments remain reachable when the viewport shrinks", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    await page.route("**/api/files/upload?*", route => route.fulfill({ json: { ok: true } }));
    await page.goto(workspaceRoute(VISUAL_CWD, "/new"));
    const input = page.getByRole("combobox", { name: "Message", exact: true });
    await expect(input).toBeVisible();
    await input.fill("A long research question. ".repeat(150));
    await page.locator('input[type="file"]').setInputFiles({ name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("sample") });
    await expect(page.getByLabel("Remove attachment sample.txt")).toBeVisible();
    await input.focus();
    await page.setViewportSize({ width: 375, height: 500 });
    await expect(input).toBeVisible();
    const attach = page.getByRole("button", { name: "Attach files" });
    await expect(attach).toBeVisible();
    const attachBox = (await attach.boundingBox())!;
    expect(attachBox.width).toBeGreaterThanOrEqual(44);
    expect(attachBox.height).toBeGreaterThanOrEqual(44);
    const box = (await input.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(500);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});


test.describe("mobile lightweight formats", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("source, CSV and image previews do not load scientific viewers", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    const names = ["sample.py", "sample.csv", "sample.svg"];
    const heavy: string[] = [];
    page.on("request", request => {
      if (/TablePreview-|TableChart-|vendor-echarts|MoleculeView-|vendor-three/.test(request.url())) heavy.push(request.url());
    });
    await page.route("**/api/files**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
        await route.fulfill({ json: names.map(name => ({ path: name, name, isDir: false, size: 100 })) });
        return;
      }
      const file = previewFiles[decodeURIComponent(url.pathname.split("/").pop() || "")];
      if (!file) { await route.continue(); return; }
      if (url.pathname.includes("/serve/")) await route.fulfill({ contentType: file.mime || "text/plain", body: file.data });
      else await route.fulfill({ json: { encoding: "utf8", data: file.data } });
    });
    await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
    for (const name of names) {
      await page.locator("#main-content").getByRole("button", { name, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Open file previews" });
      await expect(dialog).toBeVisible();
      if (name === "sample.py") await expect(dialog.getByText("# Fit the measurements")).toBeVisible();
      if (name === "sample.csv") await expect(dialog.getByText(/sample,value,error/)).toBeVisible();
      if (name === "sample.svg") await expect(dialog.locator("img").first()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
    }
    expect(heavy).toEqual([]);
  });
});

test("workspace tools remain navigable at narrow widths", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "narrow viewport coverage");
  for (const width of [320, 375, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 812 });
    for (const route of ["files", "memory", "runs"]) {
      await page.goto(workspaceRoute(VISUAL_CWD, `/${route}`));
      const main = page.locator("#main-content");
      const back = main.getByRole("link", { name: "Back to conversation" });
      await expect(back).toBeVisible();
      await expect(async () => {
        const box = await back.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      }).toPass();
      expect(await back.evaluate(element => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return hit === element || element.contains(hit);
      })).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  }
});

test("dark mobile landing keeps controls visible", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "mobile dark coverage");
  await page.addInitScript(() => localStorage.setItem("pi-science.theme", JSON.stringify("dark")));
  await page.goto(workspaceRoute(VISUAL_CWD, "/new"));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const input = page.getByRole("combobox", { name: "Message", exact: true });
  await expect(input).toBeVisible();
  await expect(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("memory filters stay reachable and preserve their scope on a phone", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "mobile filter coverage");
  await page.setViewportSize({ width: 320, height: 812 });
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  const filters = page.getByRole("group", { name: "Filter memories" });
  for (const name of ["All", "User memories", "Project memories", "Pending review"]) {
    const button = filters.getByRole("button", { name: new RegExp(`^${name}`) });
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
  }
});
