import type { Locator, Page } from "@playwright/test";
import { expect, test, waitForConversationSettled, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_LANDING_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";
import { previewFiles, previewPdf } from "./fixtures/preview-files";

const sessionRoute = workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`);
const specializedViewerAsset = /^(?:MoleculeView|MeshView|GenomeView|FitsView|DosView|BandView|QCodeView|AnomalyMapView|PhaseView|OfficePreview|molecular-surface|mol-plugin-ui|plugin-spec|NotebookEditor|NotebookPanel|NotebookOutputs|TablePreview|TableChart|molstar|vendor-(?:three|openchemlib|echarts|docx|pptx|exceljs))-/;

async function expectPointerTarget(control: Locator) {
  await expect.poll(() => control.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const bottom = top + (viewport?.height ?? window.innerHeight);
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      withinViewport: rect.top >= top && rect.bottom <= bottom && rect.left >= 0 && rect.right <= window.innerWidth,
      pointerTarget: hit !== null && element.contains(hit),
    };
  }), { message: `pointer target for ${control}` }).toEqual({ withinViewport: true, pointerTarget: true });
}

async function setVisualViewportHeight(page: Page, height: number) {
  await page.evaluate(height => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: height });
    viewport.dispatchEvent(new Event("resize"));
  }, height);
}

test.describe("touch file actions", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("scientific file offers fallback, copy, download and conversation reference", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    const filename = "structure.pdb";
    const viewerRequests: string[] = [];
    page.on("request", request => {
      if (specializedViewerAsset.test(new URL(request.url()).pathname.split("/").pop() ?? "")) viewerRequests.push(request.url());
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
    // Simulate a keyboard that shrinks only the visual viewport, as on iOS.
    await setVisualViewportHeight(page, 500);
    const attach = page.getByRole("button", { name: "Attach files" });
    await expectPointerTarget(input);
    await expectPointerTarget(attach);
    const attachBox = (await attach.boundingBox())!;
    expect(attachBox.width).toBeGreaterThanOrEqual(44);
    expect(attachBox.height).toBeGreaterThanOrEqual(44);
    await expectPointerTarget(page.getByRole("button", { name: "Approval mode" }));
    await expectPointerTarget(page.getByRole("button", { name: "Send message" }));
    await expect(page.getByLabel("Remove attachment sample.txt")).toBeVisible();
    expect(await page.evaluate(() => window.innerHeight)).toBe(812);
    await setVisualViewportHeight(page, 812);
    await expectPointerTarget(attach);
  });

  test("back to latest receives a tap after scrolling up in a populated thread", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    await page.goto(sessionRoute);
    await waitForConversationSettled(page);
    const scroller = page.locator(".conversation-scroller");
    await expect.poll(() => scroller.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(200);
    await scroller.hover();
    await page.mouse.wheel(0, -600);
    const latest = page.getByRole("button", { name: "Back to latest" });
    await expect(latest).toBeVisible();
    await expectPointerTarget(latest);
    await latest.tap();
    await expect.poll(() => scroller.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop))
      .toBeLessThan(5);
    await expect(latest).toBeHidden();
  });

  test("send and stop receive taps in a shortened viewport", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    await page.route(`**/api/sessions/${VISUAL_SESSION}/prompts?*`, route => route.fulfill({
      status: 202,
      json: { status: "accepted", client_message_id: route.request().postDataJSON().client_message_id },
    }));
    await page.goto(sessionRoute);
    await waitForConversationSettled(page);
    const input = page.getByRole("combobox", { name: "Message", exact: true });
    await input.fill("Summarize the measurements.");
    await setVisualViewportHeight(page, 360);
    const send = page.getByRole("button", { name: "Send message" });
    await expectPointerTarget(send);
    await send.tap();
    const stop = page.getByRole("button", { name: "Stop generation" });
    await expectPointerTarget(stop);
    await stop.tap();
    await expect(stop).toBeHidden();
  });

  test("a pending approval stays reachable in a shortened viewport", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    await page.setExtraHTTPHeaders({ "x-visual-pending-approval": "1" });
    const responsePattern = `**/api/sessions/${VISUAL_SESSION}/interactions/keyboard-approval?*`;
    await page.route(responsePattern, route => route.fulfill({ json: { ok: true } }));
    await page.goto(sessionRoute);
    await setVisualViewportHeight(page, 360);
    const allow = page.getByRole("button", { name: "Allow once" });
    await expect(allow).toBeEnabled();
    await expectPointerTarget(allow);
    const interaction = page.waitForRequest(responsePattern);
    await allow.tap();
    expect((await interaction).postDataJSON()).toMatchObject({ confirmed: true });
    await expect(allow).toBeHidden();
  });
});

const previewFixtures = {
  ...previewFiles,
  "sample.pdf": previewPdf,
  "sample.md": { data: "# Reading notes" },
  "analysis.ipynb": { data: '{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}' },
  "unknown.bin": { data: Buffer.from([0, 1, 255]) },
};

async function mockPreviewFiles(page: Page, names: string[]) {
  const contentReads: string[] = [];
  await page.route("**/api/files**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files/search" || (url.pathname === "/api/files" && !url.searchParams.get("subdir"))) {
      const query = url.searchParams.get("q") ?? "";
      await route.fulfill({ json: names.filter(name => name.includes(query)).map(name => ({ path: name, name, isDir: false, size: 100 })) });
      return;
    }
    const name = decodeURIComponent(url.pathname.split("/").pop() || "");
    const file = (previewFixtures as typeof previewFiles)[name];
    if (!file) { await route.continue(); return; }
    if (url.pathname.includes("/serve/")) {
      await route.fulfill({ contentType: file.mime || "text/plain", body: file.data });
    } else {
      contentReads.push(name);
      const binary = Buffer.isBuffer(file.data);
      await route.fulfill({ json: { encoding: binary ? "base64" : "utf8", data: file.data.toString(binary ? "base64" : undefined) } });
    }
  });
  return contentReads;
}

test.describe("mobile lightweight formats", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const viewport of [{ width: 375, height: 812 }, { width: 844, height: 390 }]) {
    test(`limits preview loads on touch at ${viewport.width}×${viewport.height}`, async ({ page }, info) => {
      test.skip(info.project.name !== "mobile", "touch mobile coverage");
      await page.setViewportSize(viewport);
      const files = {
        "sample.py": /# Fit the measurements/,
        "sample.csv": /sample,value,error/,
        "sample.md": /Reading notes/,
        "sample.svg": null,
        "sample.pdf": null,
        "sample.pdb": /Preview is available on desktop/,
        "sample.fits": /Preview is available on desktop/,
        "sample.bed": /Preview is available on desktop/,
        "sample.stl": /Preview is available on desktop/,
        "analysis.ipynb": /Preview is available on desktop/,
        "unknown.bin": /Preview is available on desktop/,
      };
      const contentReads = await mockPreviewFiles(page, Object.keys(files));
      const heavy: string[] = [];
      page.on("request", request => {
        const asset = new URL(request.url()).pathname.split("/").pop() ?? "";
        if (specializedViewerAsset.test(asset)) heavy.push(asset);
      });
      await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
      const dialog = page.getByRole("dialog", { name: "Open file previews" });
      const main = page.locator("#main-content");
      const search = main.getByRole("searchbox", { name: "Search files by name or type" });
      for (const [name, expected] of Object.entries(files)) {
        // At landscape height the virtualized tree mounts only a few rows.
        await search.fill(name);
        await main.getByRole("tree").getByText(name, { exact: true }).click({ timeout: 10_000 });
        const panel = dialog.getByRole("tabpanel", { name, exact: true });
        if (expected) await expect(panel.getByText(expected).first()).toBeVisible();
        else if (name === "sample.pdf") await expect(panel.locator("iframe")).toHaveAttribute("src", /sample.pdf/);
        else await expect(panel.getByRole("img", { name })).toBeVisible();
        await expect(panel.getByRole("button", { name: "Edit file" })).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
      expect([...new Set(contentReads)].sort()).toEqual(["sample.csv", "sample.md", "sample.py", "unknown.bin"]);
      await page.goto(sessionRoute);
      await page.getByRole("button", { name: "Open session kernel" }).click();
      await expect(dialog.getByText(/desktop/i)).toBeVisible();
      expect(heavy).toEqual([]);
    });
  }
});

test("a narrow desktop window keeps the table viewer", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "verify desktop input at the narrow breakpoint once");
  await mockPreviewFiles(page, ["sample.csv"]);
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
  await page.locator("#main-content").getByRole("button", { name: "sample.csv", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Open file previews" });
  await expect(preview.getByRole("columnheader", { name: "value" })).toBeVisible();
  await expect(preview.getByRole("button", { name: "Edit file" })).toBeVisible();
});

test.describe("touch project actions", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("search, sort, view, create, and import stay reachable from 320 to 430px", async ({ page }, info) => {
    test.skip(info.project.name !== "mobile", "touch mobile coverage");
    await page.goto("/");
    const search = page.getByRole("searchbox", { name: /Search projects/ });
    const sort = page.getByRole("button", { name: "Sort projects" });
    const list = page.getByRole("button", { name: "List view" });
    const create = page.getByRole("button", { name: "New workspace", exact: true });
    const importFolder = page.getByRole("button", { name: "Import folder" });
    for (const width of [320, 375, 390, 430]) {
      await page.setViewportSize({ width, height: 812 });
      for (const control of [search, sort, list, create, importFolder]) {
        await expectPointerTarget(control);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 320, height: 812 });
    await search.fill("Shikimate");
    await expect(page.getByRole("link", { name: "Open Visual Demo", exact: true })).toBeHidden();
    await expect(page.getByRole("link", { name: "Open Shikimate Project", exact: true })).toBeVisible();
    await list.tap();
    await sort.tap();
    await page.getByText("Name A–Z", { exact: true }).tap();
    await create.tap();
    await expect(page.getByRole("dialog", { name: "Create project" })).toBeVisible();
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

test("the empty executions view can start a conversation at 320px", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile", "narrow empty state coverage");
  await page.setViewportSize({ width: 320, height: 812 });
  await page.goto(workspaceRoute(VISUAL_LANDING_CWD, "/runs"));
  await expect(page.getByText("No conversations in this workspace")).toBeVisible();
  const start = page.getByRole("link", { name: "Start a conversation" });
  await expectPointerTarget(start);
  await start.click();
  await expectPointerTarget(page.getByRole("combobox", { name: "Message", exact: true }));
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
