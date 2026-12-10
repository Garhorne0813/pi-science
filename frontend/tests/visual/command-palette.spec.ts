import AxeBuilder from "@axe-core/playwright";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

test("opens command palette via shortcut and button, filters and navigates @accessibility", async ({ page }, testInfo) => {
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toBeVisible();

  // Trigger via global Mod+K shortcut across viewports and verify groups + search + Escape focus return.
  const openBtn = page.getByRole("button", { name: "Open command palette", exact: true });
  if (await openBtn.isVisible()) {
    await openBtn.focus();
  }
  await page.keyboard.press("ControlOrMeta+k");

  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Research history").first()).toBeVisible();
  await expect(dialog.getByText("Files").first()).toBeVisible();
  await expect(dialog.getByText("Settings").first()).toBeVisible();
  await expect(dialog.getByText("Navigation").first()).toBeVisible();

  await page.evaluate(() => Promise.race([
    Promise.all(
      document.getAnimations()
        .filter((animation) => animation.playState === "running")
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
    new Promise((resolve) => setTimeout(resolve, 1_000)),
  ]));

  if (testInfo.project.name.startsWith("desktop") || testInfo.project.name === "wide") {
    const viewport = page.viewportSize()!;
    const box = (await dialog.boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThanOrEqual(4);
    expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThanOrEqual(4);
  }

  const violations = (
    await new AxeBuilder({ page }).include('dialog[open], [role="dialog"]').analyze()
  ).violations.filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(violations, `command palette axe (${testInfo.project.name})`).toEqual([]);

  await dialog.getByRole("combobox").fill("All executions");
  await expect(dialog.getByRole("option", { name: "All executions" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  if (await openBtn.isVisible()) {
    await expect(openBtn).toBeFocused();
    await openBtn.click();
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  } else {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  }

  const reopened = page.getByRole("dialog", { name: "Command palette" });
  await reopened.getByRole("combobox").fill("Model connections");
  await reopened.getByRole("option", { name: /Model connections/ }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});
