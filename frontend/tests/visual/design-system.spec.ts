import { expect, selectSettingsSection, test, waitForConversationSettled, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_LANDING_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

test("appearance keeps the product canvas, theme previews and Astryx controls in sync", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "switches both schemes in one run");
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await selectSettingsSection(dialog, "General & appearance");

  const root = page.locator("html");
  const canvas = page.locator("body");
  const light = dialog.getByRole("button", { name: "Light", exact: true });
  const dark = dialog.getByRole("button", { name: "Dark", exact: true });
  const system = dialog.getByRole("button", { name: "Follow system", exact: true });
  const lightThumb = light.locator('[data-theme="light"]');
  const darkThumb = dark.locator('[data-theme="dark"]');
  await expect(root).toHaveAttribute("data-astryx-theme", "pi-science");
  await expect(lightThumb).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(darkThumb).toHaveCSS("background-color", "rgb(17, 19, 23)");

  await dark.click();
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(canvas).toHaveCSS("background-color", "rgb(17, 19, 23)");
  let releaseEntry!: () => void;
  const entryHeld = new Promise<void>((release) => { releaseEntry = release; });
  await page.route(/\/assets\/index-[^.]+\.js$/, async (route) => {
    await entryHeld;
    await route.continue();
  }, { times: 1 });
  try {
    await page.reload({ waitUntil: "commit" });
    await expect(canvas).toHaveCSS("background-color", "rgb(17, 19, 23)");
    await expect(page.locator("#root")).toBeEmpty();
  } finally {
    releaseEntry();
  }
  await selectSettingsSection(dialog, "General & appearance");

  await system.click();
  await expect(canvas).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(canvas).toHaveCSS("background-color", "rgb(17, 19, 23)");
  const control = dialog.getByRole("button", { name: /^Language:/ });
  await control.click();
  await expect(page.getByRole("menuitemradio").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(control).toBeFocused();

  await light.click();
  await expect(canvas).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(light).toHaveAttribute("aria-pressed", "true");
  await expect(darkThumb).toHaveCSS("background-color", "rgb(17, 19, 23)");
});

test("Composer guides model and approval setup above the input card", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "mobile"].includes(testInfo.project.name), "checks the regular and compact toolbars");
  await page.route("**/api/model-selection/default", (route) => route.fulfill({
    json: { scope: "default", selection: { model: null, thinking: "off" } },
  }));
  await page.route("**/api/settings/approval", (route) => route.fulfill({
    status: 404, json: { error: "No approval preferences" },
  }));
  await page.goto(workspaceRoute(VISUAL_LANDING_CWD));

  const card = page.locator(".composer-container");
  const model = page.getByRole("status").filter({ hasText: "Choose a model before sending a message." });
  const approval = page.getByRole("status").filter({ hasText: "Choose an approval mode for this conversation." });
  await expect(model).toBeVisible();
  await expect(approval).toBeVisible();
  await expect(card.getByRole("status").filter({ hasText: /Choose a model before sending|Choose an approval mode for this conversation/ })).toHaveCount(0);
  for (const notice of [model, approval]) {
    await expect(notice).toHaveCSS("font-size", "13px");
    const box = (await notice.boundingBox())!;
    expect(box.y + box.height).toBeLessThan((await card.boundingBox())!.y);
  }
  await page.screenshot({ path: testInfo.outputPath("composer-setup.png"), animations: "disabled" });
  await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();

  await page.getByRole("button", { name: "Approval mode", exact: true }).click();
  await page.getByRole("menuitem", { name: /Ask for approval/ }).click();
  await expect(approval).toBeHidden();
  await page.getByRole("button", { name: "Select model and thinking level and view context", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /^Model/ })).toBeVisible();
});

test("Composer links an empty model catalog to Model connections", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "checks the Settings destination");
  await page.route("**/api/model-selection/catalog*", (route) => route.fulfill({ json: { available_models: [] } }));
  await page.goto(workspaceRoute(VISUAL_LANDING_CWD));
  await expect(page.getByRole("status").filter({ hasText: "Configure a provider and model" })).toBeVisible();
  await page.getByRole("button", { name: "Model connections", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("tab", { name: "Model connections" })).toHaveAttribute("aria-selected", "true");
});

test("inspector code keeps the gutter aligned and copies mixed line endings", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "resizes the desktop preview");
  const filename = "mixed.py";
  const longLine = "x".repeat(420);
  const source = `# 研究 🧪\r\n\rprint(1)\n${longLine}\r\n`;
  await page.route("**/api/files**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
      const response = await route.fetch();
      const entries = await response.json();
      await route.fulfill({ response, json: [...entries, { path: filename, name: filename, isDir: false, size: source.length, modified: 1755268800000 }] });
    } else if (url.pathname === "/api/files/" + filename) {
      await route.fulfill({ json: { encoding: "utf8", data: source } });
    } else {
      await route.continue();
    }
  });
  await page.goto(`/workspace/${encodeURIComponent(VISUAL_CWD)}/session/${VISUAL_SESSION}`);
  await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
  await page.getByRole("region", { name: "Workspace file tree" }).getByRole("button", { name: filename, exact: true }).click();
  const panel = page.getByRole("tabpanel").filter({ has: page.locator('[data-variant="file"]') });
  const code = panel.locator("pre code.hljs");
  const gutter = panel.locator('pre[aria-hidden="true"]');
  await expect(code).toBeVisible();
  expect(await gutter.textContent()).toBe("1\n2\n3\n4");
  expect(await code.textContent()).toBe(source.replace(/\r\n?/g, "\n"));
  await page.evaluate(() => document.fonts.ready);

  async function verifyGeometry() {
    const measurements = await code.evaluate((element) => {
      const pre = element.closest("pre")!;
      const numbers = pre.previousElementSibling!;
      const scroller = pre.parentElement!;
      const range = document.createRange();
      const gutterText = numbers.firstChild!;
      range.setStart(gutterText, 0);
      range.setEnd(gutterText, 1);
      const gutterStart = range.getBoundingClientRect().top;
      range.setStart(gutterText, 6);
      range.setEnd(gutterText, 7);
      const gutterDelta = range.getBoundingClientRect().top - gutterStart;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const first = walker.nextNode()!;
      let last = first;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node;
      range.setStart(first, 0);
      range.setEnd(first, 1);
      const codeStart = range.getBoundingClientRect().top;
      const lastLineIndex = (last.nodeValue ?? "").indexOf("xxx");
      range.setStart(last, lastLineIndex);
      range.setEnd(last, lastLineIndex + 1);
      const codeDelta = range.getBoundingClientRect().top - codeStart;
      scroller.scrollLeft = 200;
      return { gutterDelta, codeDelta, scrollLeft: scroller.scrollLeft };
    });
    expect(measurements.gutterDelta).toBeGreaterThan(0);
    expect(Math.abs(measurements.gutterDelta - measurements.codeDelta)).toBeLessThanOrEqual(1);
    expect(measurements.scrollLeft).toBeGreaterThan(0);
  }
  await verifyGeometry();
  await panel.locator("[data-preview-viewport]").dispatchEvent("wheel", { deltaY: -48, ctrlKey: true, cancelable: true });
  await expect(code).toHaveCSS("font-size", "13.75px");
  await verifyGeometry();

  const viewer = code.locator("../..");
  await viewer.focus();
  await viewer.press("ControlOrMeta+a");
  const copied = await code.evaluate((element) => {
    const clipboardData = new DataTransfer();
    element.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }));
    return clipboardData.getData("text/plain");
  });
  expect(copied).toBe(source);
});

test("conversation header actions share one centerline with the floating preview controls", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "desktop header geometry");
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await waitForConversationSettled(page);

  const actions = [
    page.getByRole("button", { name: "Open session kernel", exact: true }),
    page.getByRole("button", { name: /executions? in this session/ }),
    page.getByRole("button", { name: "Show file tree", exact: true }),
    page.getByRole("button", { name: "Show preview panel", exact: true }),
  ];
  for (const action of actions) await expect(action).toBeVisible();
  const centers = await Promise.all(actions.map(async (action) => {
    const box = (await action.boundingBox())!;
    return box.y + box.height / 2;
  }));
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
});

test("conversation header reserves only the live floating controls", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "desktop header geometry");
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await waitForConversationSettled(page);

  const main = page.locator("#main-content");
  const executions = page.getByRole("button", { name: /executions? in this session/ });
  const inset = async () => {
    const mainBox = (await main.boundingBox())!;
    const buttonBox = (await executions.boundingBox())!;
    return mainBox.x + mainBox.width - (buttonBox.x + buttonBox.width);
  };
  await expect.poll(async () => Math.abs(await inset() - 76)).toBeLessThanOrEqual(1);

  await page.getByRole("button", { name: "Show file tree", exact: true }).click();
  await expect(page.getByRole("region", { name: "Workspace file tree" })).toBeVisible();
  await expect.poll(async () => Math.abs(await inset() - 16)).toBeLessThanOrEqual(1);
});

test("inspector reading surface is distinct from the tree and tab bar", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "desktop surface hierarchy");
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await waitForConversationSettled(page);

  await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
  const tree = page.getByRole("region", { name: "Workspace file tree" });
  await expect(tree).toBeVisible();
  await expect(tree).toHaveCSS("background-color", "rgb(246, 247, 249)");
  await expect(page.locator(".preview-tab-bar")).toHaveCount(0);

  await tree.getByRole("button", { name: "analysis", exact: true }).click();
  await tree.getByRole("button", { name: "report.md" }).click();
  const tabBar = page.locator(".preview-tab-bar");
  const viewport = page.getByRole("tabpanel").locator("[data-preview-viewport]");
  await expect(viewport).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(tabBar).toHaveCSS("background-color", "rgb(246, 247, 249)");
  await expect(tabBar.locator("[data-inspector-tab-item]").first()).toHaveCSS("background-color", "rgb(255, 255, 255)");

  await page.getByRole("button", { name: "Hide file tree", exact: true }).click();
  await expect(tree).toHaveCount(0);
  await expect(viewport).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(tabBar).toHaveCSS("background-color", "rgb(246, 247, 249)");
});

test("feedback uses a neutral toast surface with a distinct status icon", async ({ page }, testInfo) => {
  const dark = testInfo.project.name === "desktop-dark";
  test.skip(!["desktop-light", "desktop-dark", "mobile"].includes(testInfo.project.name), "checks both schemes and a narrow screen");
  const surface = dark ? "rgb(36, 40, 50)" : "rgb(255, 255, 255)";
  await page.route("**/api/project/archives?*", (route) => route.fulfill({
    status: 503, json: { error: "Historical archives are temporarily unavailable." },
  }));
  await page.route("**/api/memory/records?*", (route) =>
    route.request().method() === "POST" ? route.fulfill({ json: {} }) : route.continue(),
  );
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));

  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Historical research archives", exact: true }).click();
  const error = page.locator('.astryx-toast[data-type="error"]');
  await expect(error).toContainText("Historical archives are temporarily unavailable.");
  await expect(error).toHaveCSS("background-color", surface);
  const bounds = await error.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  const errorIcon = error.locator(".text-error-text");
  await expect(errorIcon).toBeVisible();
  await expect(errorIcon).toHaveCSS("color", dark ? "rgb(255, 120, 120)" : "rgb(200, 30, 30)");
  await error.screenshot({ path: testInfo.outputPath("error-toast.png"), animations: "disabled" });
  await error.getByRole("button", { name: /dismiss/i }).click();
  await expect(error).toBeHidden();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "New memory", exact: true }).click();
  await page.getByRole("textbox", { name: "Body", exact: true }).fill("Recorded observation");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const success = page.locator('.astryx-toast[data-type="info"]').filter({ hasText: "Saved" });
  await expect(success).toHaveCSS("background-color", surface);
  await expect(success.locator(".text-ok-text")).toBeVisible();
});
