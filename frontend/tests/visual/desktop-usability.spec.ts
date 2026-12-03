import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD } from "./fixtures/data.mjs";
import { settingsSchema } from "@pi-science/contracts";

test.beforeEach(async ({ page }, info) => { void page; test.skip(!info.project.name.startsWith("desktop"), "Desktop usability acceptance"); });

test("file load failure is not an empty folder and keyboard actions remain visible", async ({ page }, info) => {
  let failed = true;
  await page.route(/\/api\/files\?/, route => failed ? route.fulfill({ status: 503, json: { error: "Offline" } }) : route.fulfill({ json: [{ name: "研究样本_重复测量_2026_最终版本.csv", path: "study.csv", isDir: false, size: 24, modified: 1786795200 }] }));
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
  const main = page.locator("#main-content");
  await expect(page.getByRole("alert").filter({ hasText: "Offline" }).first()).toBeVisible();
  await expect(main.getByText("This directory is empty", { exact: false })).toHaveCount(0);
  failed = false;
  await main.getByRole("button", { name: "Refresh files", exact: true }).click();
  const file = main.getByRole("button", { name: "研究样本_重复测量_2026_最终版本.csv", exact: true });
  await expect(file).toBeVisible();
  await file.focus();
  await expect(file).toBeFocused();
  await file.click({ button: "right" });
  const remove = page.getByRole("menuitem", { name: "Delete", exact: true });
  await expect(remove).toBeVisible();
  await expect(remove).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("files-keyboard.png") });
});

test("scrolling the file tree dismisses an open cursor-anchored context menu", async ({ page }) => {
  const manyFiles = Array.from({ length: 60 }, (_, index) => ({
    name: `cohort_${String(index + 1).padStart(2, "0")}_measurements.csv`,
    path: `cohort_${String(index + 1).padStart(2, "0")}_measurements.csv`,
    isDir: false,
    size: 128,
    modified: 1786795200,
  }));
  await page.route(/\/api\/files\?/, (route) => route.fulfill({ json: manyFiles }));
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));

  const tree = page.locator("#main-content").getByRole("tree");
  const firstFile = tree.getByRole("button", { name: "cohort_01_measurements.csv", exact: true });
  await expect(firstFile).toBeVisible();

  await firstFile.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "cohort_01_measurements.csv", exact: true });
  await expect(menu).toBeVisible();

  // Wheel-scroll the file list away from the open menu: the context menu must
  // dismiss instead of remaining at the old viewport point over a different row.
  const listBox = (await tree.boundingBox())!;
  const menuBox = (await menu.boundingBox())!;
  const wheelY = Math.min(listBox.y + listBox.height - 24, menuBox.y + menuBox.height + 40);
  await page.mouse.move(listBox.x + 24, wheelY);
  await page.mouse.wheel(0, 320);

  await expect
    .poll(() =>
      tree.evaluate(
        (el) => el.scrollTop > 0 || Array.from(el.querySelectorAll("*")).some((node) => node.scrollTop > 0),
      ),
    )
    .toBe(true);
  await expect(menu).toHaveCount(0);
});

test("memory errors keep unknown counts and offer section retry", async ({ page }) => {
  await page.route("**/api/memory/records?*", route => route.fulfill({ status: 503, json: { error: "Offline" } }));
  await page.route("**/api/memory/reviews?*", route => route.fulfill({ status: 503, json: { error: "Offline" } }));
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  await expect(page.getByRole("alert").filter({ hasText: "Could not load Memories" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Pending review (Unavailable)", exact: true })).toBeVisible();
  await expect(page.getByText("0 memories", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
});

test("memory settings autosave survives switching tabs", async ({ page }, info) => {
  let settings = { ...settingsSchema.parse({ enabled: true }), revision: 1 };
  await page.route("**/api/memory/settings*", route => {
    if (route.request().method() === "PATCH") {
      const patch = route.request().postDataJSON();
      expect(patch.expectedRevision).toBe(settings.revision);
      settings = { ...settingsSchema.parse(patch.settings), revision: settings.revision + 1 };
    }
    return route.fulfill({ json: settings });
  });
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  await page.getByRole("button", { name: "Memory settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("spinbutton", { name: "Daily token limit", exact: true }).fill("12345");
  await dialog.getByRole("tab", { name: "General & appearance", exact: true }).click();
  await dialog.getByRole("tab", { name: "Memory", exact: true }).click();
  await expect(dialog.getByRole("spinbutton", { name: "Daily token limit", exact: true })).toHaveValue("12345");
  await expect(dialog.getByRole("status").filter({ hasText: /^No unsaved changes$/ })).toBeVisible();
  expect(settings.budget.dailyTokens).toBe(12345);
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("settings-autosave.png") });
});

test("discard confirmation traps focus and Escape preserves the underlying memory editor", async ({ page }) => {
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  await page.getByRole("button", { name: "Create memory", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Create memory", exact: true });
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill("Unsaved draft");
  await editor.getByRole("button", { name: "Close", exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toBeVisible();
  await expect(confirmation.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirmation.getByRole("button", { name: "Discard changes", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Title", exact: true })).toHaveValue("Unsaved draft");
  await expect(editor.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await editor.getByRole("button", { name: "Close", exact: true }).click();
  await confirmation.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(editor).toHaveCount(0);
});
