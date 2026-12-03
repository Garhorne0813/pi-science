import { expect, test } from "./fixtures/app.fixture";

test("settings select menus match their triggers and dismiss one another", async ({ page }, info) => {
  test.skip(!["desktop-light", "desktop-dark", "mobile"].includes(info.project.name));
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const general = dialog.getByRole("tab", { name: "General & appearance", exact: true });
  await general.click();
  const language = dialog.getByRole("button", { name: /^Language: / });
  const layout = dialog.getByRole("button", { name: /^Conversation and preview layout: / });
  await language.click();
  const languageMenu = page.getByRole("menu", { name: "Language", exact: true });
  await expect(languageMenu).toBeVisible();
  await expect.poll(async () => {
    const [trigger, menu] = await Promise.all([language.boundingBox(), languageMenu.boundingBox()]);
    return trigger && menu ? Math.abs(trigger.width - menu.width) : Infinity;
  }).toBeLessThanOrEqual(1);
  const [triggerBox, menuBox] = await Promise.all([language.boundingBox(), languageMenu.boundingBox()]);
  expect(Math.abs(triggerBox!.x - menuBox!.x)).toBeLessThanOrEqual(1);
  await layout.click();
  await expect(languageMenu).not.toBeVisible();
  const layoutMenu = page.getByRole("menu", { name: "Conversation and preview layout", exact: true });
  await expect(layoutMenu).toBeVisible();
  await expect.poll(async () => {
    const [trigger, menu] = await Promise.all([layout.boundingBox(), layoutMenu.boundingBox()]);
    return trigger && menu ? Math.abs(trigger.width - menu.width) : Infinity;
  }).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(layoutMenu).not.toBeVisible();
  await expect(layout).toBeFocused();
});

test("wide field and compact selects keep their menu within the trigger width", async ({ page }, info) => {
  test.skip(!["desktop-light", "mobile"].includes(info.project.name));
  await page.route("**/api/settings/network", (route) => route.fulfill({ json: {
    revision: 1, rules: [], profiles: { analysis: { allowedDomains: [], deniedDomains: [] }, mcp: { allowedDomains: [], deniedDomains: [] } },
  } }));
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("tab", { name: "Network access rules", exact: true }).click();
  const field = dialog.getByRole("button", { name: /^Applies to: / });
  await field.click();
  const menu = page.getByRole("menu", { name: "Applies to", exact: true });
  await expect(menu).toBeVisible();
  await expect.poll(async () => {
    const [trigger, popup] = await Promise.all([field.boundingBox(), menu.boundingBox()]);
    return trigger && popup ? Math.abs(trigger.width - popup.width) : Infinity;
  }).toBeLessThanOrEqual(1);
  await expect(menu.locator(".astryx-dropdown-menu-radio").first()).toBeHidden();
  const selected = menu.getByRole("menuitemradio", { checked: true });
  await expect(selected.locator("svg.lucide-check")).toBeVisible();
  await page.keyboard.press("Escape");
  const back = dialog.getByRole("button", { name: "Back to settings", exact: true });
  if (await back.isVisible()) await back.click();
  await dialog.getByRole("tab", { name: "Agent behavior", exact: true }).click();
  const compact = dialog.getByRole("button", { name: /^Inline citation style: / });
  await compact.click();
  const compactMenu = page.getByRole("menu", { name: "Inline citation style", exact: true });
  await expect(compactMenu).toBeVisible();
  await expect.poll(async () => {
    const [trigger, popup] = await Promise.all([compact.boundingBox(), compactMenu.boundingBox()]);
    return trigger && popup ? Math.abs(trigger.width - popup.width) : Infinity;
  }).toBeLessThanOrEqual(1);
  expect(await compactMenu.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});
