import type { Locator, Page } from "@playwright/test";
import { FIXTURES } from "./fixtures/data.mjs";
import { expect, test } from "./fixtures/app.fixture";

async function expectMenuGeometry(page: Page, trigger: Locator, menu: Locator) {
  await expect(async () => {
    const [a, b] = await Promise.all([trigger.boundingBox(), menu.boundingBox()]);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    const viewport = page.viewportSize()!;
    expect(b!.width).toBeGreaterThanOrEqual(a!.width - 1);
    expect(b!.x).toBeGreaterThanOrEqual(-1);
    expect(b!.x + b!.width).toBeLessThanOrEqual(viewport.width + 1);
    const alignmentError = Math.min(Math.abs(a!.x - b!.x), Math.abs(a!.x + a!.width - b!.x - b!.width));
    // Astryx slides a wide menu at a viewport edge to keep it on screen.
    const edgeClearance = Math.min(b!.x, viewport.width - b!.x - b!.width);
    expect(alignmentError <= 2 || edgeClearance <= 17, JSON.stringify({ trigger: a, menu: b })).toBe(true);
  }).toPass({ timeout: 5000 });
}

test("settings select menus align with their triggers and dismiss one another", async ({ page }, info) => {
  test.skip(!["desktop-light", "desktop-dark", "mobile"].includes(info.project.name));
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  const general = dialog.getByRole("tab", { name: "General & appearance", exact: true });
  await general.click();
  const language = dialog.getByRole("button", { name: /^Language: / });
  const layout = dialog.getByRole("button", { name: /^File tree position: / });
  await language.click();
  const languageMenu = page.getByRole("menu", { name: "Language", exact: true });
  await expect(languageMenu).toBeVisible();
  await expectMenuGeometry(page, language, languageMenu);
  await layout.click();
  await expect(languageMenu).not.toBeVisible();
  const layoutMenu = page.getByRole("menu", { name: "File tree position", exact: true });
  await expect(layoutMenu).toBeVisible();
  await expectMenuGeometry(page, layout, layoutMenu);
  await page.keyboard.press("Escape");
  await expect(layoutMenu).not.toBeVisible();
  await expect(layout).toBeFocused();
});

test("field and compact selects keep their menu aligned and within the viewport", async ({ page }, info) => {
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
  await expectMenuGeometry(page, field, menu);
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
  await expectMenuGeometry(page, compact, compactMenu);
  expect(await compactMenu.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  for (const option of await compactMenu.getByRole("menuitemradio").all()) {
    const label = option.locator("span.whitespace-normal").first();
    const hint = option.locator(".settings-select-end span");
    const [labelBox, hintBox, optionBox] = await Promise.all([label.boundingBox(), hint.boundingBox(), option.boundingBox()]);
    expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(hintBox!.x + 1);
    expect(hintBox!.x + hintBox!.width).toBeLessThanOrEqual(optionBox!.x + optionBox!.width + 1);
  }
  await expect(compactMenu.getByRole("menuitemradio", { checked: true }).locator("svg.lucide-check")).toBeVisible();
});


test("searchable model menu expands and wraps long model names", async ({ page }, info) => {
  test.skip(!["desktop-light", "mobile"].includes(info.project.name));
  const longLabel = "a-very-long-model-identifier-".repeat(5);
  await page.route("**/api/model-selection/catalog*", route => route.fulfill({ json: {
    available_models: [...FIXTURES.config.available_models, {
      ...FIXTURES.config.available_models[0], id: "long-model", model: "long-model", label: longLabel,
    }],
  } }));
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("tab", { name: "Agent behavior", exact: true }).click();
  const trigger = dialog.getByRole("button", { name: /^Default model: / });
  await expect(trigger).toBeEnabled();
  await trigger.click();
  const menu = page.getByRole("menu", { name: "Default model", exact: true });
  await expect(menu).toBeVisible();
  await expectMenuGeometry(page, trigger, menu);
  const search = page.getByRole("textbox", { name: "Search models" });
  await expect(search).toBeVisible();
  await search.fill("long-model");
  const option = menu.getByRole("menuitemradio", { name: longLabel });
  await expect(option).toBeVisible();
  const label = option.getByText(longLabel, { exact: true });
  expect(await label.evaluate((element) => {
    const style = getComputedStyle(element);
    return element.scrollWidth <= element.clientWidth + 1 && element.getBoundingClientRect().height > parseFloat(style.lineHeight) * 1.5;
  })).toBe(true);
  expect(await menu.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});
