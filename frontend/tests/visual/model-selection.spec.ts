import type { Locator, Page } from "@playwright/test";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { FIXTURES, VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

/** Select an item inside a hover-driven Radix submenu.
 *
 *  The submenu tracks the pointer through a grace area between its trigger and
 *  its content. `locator.click()` jumps the pointer in one step and re-checks
 *  actionability, which closes the submenu and then fails its hit test against
 *  the detached content. Moving the pointer the way a user does and pressing at
 *  the destination exercises the same code path without the artificial jump. */
async function selectInSubmenu(page: Page, item: Locator, trigger: Locator) {
  if (!(await trigger.isVisible())) {
    await item.click();
    return;
  }
  const triggerBox = (await trigger.boundingBox())!;
  await page.mouse.move(triggerBox.x + triggerBox.width / 2, triggerBox.y + triggerBox.height / 2, { steps: 5 });
  const itemBox = (await item.boundingBox())!;
  await page.mouse.move(itemBox.x + itemBox.width / 2, itemBox.y + itemBox.height / 2, { steps: 20 });
  await page.mouse.down();
  await page.mouse.up();
}

test("Settings defaults and Composer session selection remain independent", async ({ page }, testInfo) => {
  let defaults = { model: "deepseek/deepseek-chat", thinking: "off" };
  let session = { ...defaults };
  let defaultWrites = 0;
  let sessionWrites = 0;
  await page.route("**/api/model-selection/default", async (route) => {
    if (route.request().method() === "PUT") { defaults = route.request().postDataJSON(); defaultWrites++; }
    await route.fulfill({ json: { scope: "default", selection: defaults } });
  });
  await page.route("**/api/settings/config*", (route) => route.fulfill({ json: { ...FIXTURES.config, ...defaults } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/model-selection*`, async (route) => {
    if (route.request().method() === "PUT") { session = route.request().postDataJSON(); sessionWrites++; }
    await route.fulfill({ json: { scope: "session", session_id: VISUAL_SESSION, selection: session } });
  });
  await page.route(`**/api/sessions/${VISUAL_SESSION}/state*`, (route) => route.fulfill({ json: { ...FIXTURES.sessionState, ...session } }));
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Agent behavior", exact: true }).click();
  const model = dialog.getByRole("button", { name: /^Default model:/ });
  await expect(model).toContainText("DeepSeek Chat");
  await model.click();
  await page.getByRole("menuitemradio", { name: "DeepSeek Reasoner", exact: true }).click();
  await expect.poll(() => defaultWrites).toBe(1);
  await expect(dialog.getByText("Default model saved", { exact: true })).toBeVisible();
  expect(session).toEqual({ model: "deepseek/deepseek-chat", thinking: "off" });
  await dialog.screenshot({ path: testInfo.outputPath("model-selection-default.png"), animations: "disabled" });
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  const isDesktop = testInfo.project.name.startsWith("desktop") || testInfo.project.name === "wide";
  const composer = page.getByRole("button", { name: "Select model and thinking level and view context", exact: true });
  await expect(composer).toContainText("deepseek-chat");
  const triggerBox = (await composer.boundingBox())!;
  await composer.click();
  const rootMenu = page.getByRole("menu", { name: "Select model and thinking level and view context", exact: true });
  await expect(rootMenu).toBeVisible();
  if (isDesktop) {
    const rootBox = (await rootMenu.boundingBox())!;
    expect(rootBox.y + rootBox.height).toBeLessThanOrEqual(triggerBox.y);
  }
  await page.getByRole("menuitem", { name: /^Model/ }).click();
  const submenu = page.locator("[data-astryx-submenu-regions]").filter({ has: page.getByRole("textbox", { name: "Search models", exact: true }) });
  await expect(submenu).toBeVisible();
  await expect
    .poll(async () =>
      submenu.evaluate((el) => {
        const popover = el.closest("[popover]");
        const targets = popover && popover !== el ? [el, popover] : [el];
        return targets.some((node) => node.getAnimations().some((a) => a.playState === "running"));
      }),
    )
    .toBe(false);
  const bounds = await submenu.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (isDesktop) {
    const rootBox = (await rootMenu.boundingBox())!;
    expect(bounds!.x >= rootBox.x + rootBox.width - 1 || bounds!.x + bounds!.width <= rootBox.x + 1).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath("composer-model-menu.png"), animations: "disabled" });
  await page.getByRole("textbox", { name: "Search models", exact: true }).fill("reasoner");
  await selectInSubmenu(page, page.getByRole("menuitemradio", { name: "deepseek-reasoner", exact: true }), page.getByRole("menuitem", { name: /^Model/ }));
  await expect(composer).toContainText("deepseek-reasoner");
  await expect.poll(() => sessionWrites).toBe(1);
  await expect.poll(() => defaultWrites).toBe(1);
  expect(defaults).toEqual({ model: "deepseek/deepseek-reasoner", thinking: "off" });
  // Changing only session thinking makes the separation visible despite the
  // model IDs now matching.
  await composer.click();
  await page.getByRole("menuitem", { name: /^Effort/ }).click();
  await selectInSubmenu(page, page.getByRole("menuitemradio", { name: "High", exact: true }), page.getByRole("menuitem", { name: /^Effort/ }));
  await expect(composer).toContainText("High");
  await expect.poll(() => session.thinking).toBe("high");
  expect(defaults.thinking).toBe("off");
  if (isDesktop) {
    const approvalTrigger = page.getByRole("button", { name: "Approval mode", exact: true });
    await expect(approvalTrigger).toBeEnabled();
    const approvalTriggerBox = (await approvalTrigger.boundingBox())!;
    await approvalTrigger.click();
    const approvalMenu = page.getByRole("menu");
    await expect(approvalMenu).toBeVisible();
    const approvalPopover = approvalMenu.locator("xpath=ancestor::*[@popover][1]");
    const approvalPopoverBox = (await approvalPopover.boundingBox())!;
    expect(approvalPopoverBox.y + approvalPopoverBox.height).toBeLessThanOrEqual(approvalTriggerBox.y);
    expect(approvalPopoverBox.width).toBeLessThanOrEqual(350);
    await page.keyboard.press("Escape");
    await expect(approvalMenu).toHaveCount(0);
  }
  await page.goto("/settings");
  await dialog.getByRole("tab", { name: "Agent behavior", exact: true }).click();
  await expect(dialog.getByRole("button", { name: /^Thinking Level:/ })).toContainText("Off");
});
