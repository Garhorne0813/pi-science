import type { Locator } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures/app.fixture";
import { FIXTURES } from "./fixtures/data.mjs";

async function openSettingsTab(dialog: Locator, name: string) {
  await dialog.locator('[role="tablist"]:visible, [aria-label="Back to settings"]:visible').first().waitFor();
  const tab = dialog.getByRole("tab", { name, exact: true });
  if (!(await tab.isVisible())) {
    await dialog.getByRole("button", { name: "Back to settings", exact: true }).click();
  }
  await tab.click();
}

test.beforeEach(async ({ page }) => {
  await page.route("**/api/settings/approval", route => route.fulfill({ json: { defaultMode: "ask" } }));
});

test("the General panel scrolls cleanly without backdrop blur", async ({ page }) => {
  await page.setViewportSize({ width: Math.min(page.viewportSize()?.width ?? 1024, 1024), height: 620 });
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await openSettingsTab(dialog, "General & appearance");
  const panel = dialog.getByRole("tabpanel");
  await expect(dialog.locator("..")).toHaveCSS("backdrop-filter", "none");
  await panel.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBeGreaterThanOrEqual(0);
  await panel.evaluate((element) => { element.scrollTop = 0; });
  await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBe(0);
  await openSettingsTab(dialog, "Research memory");
  await expect(dialog.getByRole("tabpanel", { name: "Research memory" })).toBeVisible();
});

test("settings navigation, model facts and saved compaction across viewports", async ({ page }, testInfo) => {
  let threshold = 70;
  let enabled = true;
  await page.route("**/api/settings/config*", (route) => route.fulfill({ json: {
    ...FIXTURES.config, compaction_threshold_percent: threshold, compaction_enabled: enabled,
    providers: [...FIXTURES.config.providers, { id: "subscription", name: "Subscription service", models: [], has_key: true, credential_status: "connected" as const, auth: { kind: "oauth" as const, api_key_supported: false, oauth_supported: true, login_supported: false } }],
  } }));
  await page.route("**/api/settings/compaction*", async (route) => {
    const body = route.request().postDataJSON();
    threshold = body.threshold_percent;
    enabled = body.enabled;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await openSettingsTab(dialog, "General & appearance");
  await expect(dialog.getByRole("button", { name: "Light", exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  if (testInfo.project.name.startsWith("desktop") || testInfo.project.name === "wide") {
    const viewport = page.viewportSize()!;
    await expect(async () => {
      const box = (await dialog.boundingBox())!;
      expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThanOrEqual(4);
      expect(Math.abs(box.y + box.height / 2 - viewport.height / 2)).toBeLessThanOrEqual(4);
    }).toPass();
  }
  for (const tab of ["General & appearance", "Model connections", "Agent behavior"]) {
    await openSettingsTab(dialog, tab);
    await expect(dialog.getByRole("heading", { name: tab, exact: true })).toBeVisible();
    // Default selection is fetched independently from the Settings shell.
    // Audit the ready control, rather than racing its disabled loading state.
    if (tab === "Agent behavior") {
      const clearDefault = dialog.getByRole("button", { name: "Clear default model", exact: true });
      await expect(clearDefault).toBeEnabled();
      await expect(clearDefault).toHaveCSS("opacity", "1");
    }
    const violations = (await new AxeBuilder({ page }).include('dialog[open], [role="dialog"]').analyze()).violations.filter((item) => item.impact === "critical" || item.impact === "serious");
    expect(violations, `${tab} accessibility`).toEqual([]);
    expect(await dialog.getByRole("tabpanel").evaluate((element) => element.scrollWidth <= element.clientWidth + 1), `${tab} must fit the viewport`).toBe(true);
    await dialog.screenshot({ path: testInfo.outputPath(`${tab.replaceAll(" ", "-").toLowerCase()}.png`), animations: "disabled" });
    if (tab === "Model connections") {
      await expect(dialog.getByRole("button", { name: "DeepSeek", exact: true })).toBeVisible();
      const search = dialog.getByRole("textbox", { name: /Search/ });
      await search.fill("nonexistent-model");
      await expect(dialog.getByText("No services or models match your search.")).toBeVisible();
      await dialog.getByRole("button", { name: "Clear search", exact: true }).click();
      await dialog.getByRole("button", { name: "DeepSeek", exact: true }).click();
      await expect(dialog.getByText("DeepSeek Reasoner", { exact: false })).toBeVisible();
    }
  }
  await dialog.getByRole("slider").fill("80");
  await expect(dialog.getByText("51,200 tokens", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Settings saved", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save context settings", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Manage models", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Model connections", exact: true })).toBeVisible();
  const modelTab = dialog.getByRole("tab", { name: "Model connections", exact: true });
  if (await modelTab.isVisible()) await expect(modelTab).toHaveAttribute("aria-selected", "true");
});

test("native model catalog failures recover without showing an empty inventory", async ({ page }) => {
  let failed = true;
  await page.route("**/api/model-config/catalog", async route => {
    if (failed) await route.fulfill({ status: 503, json: { error: "Catalog unavailable" } });
    else await route.continue();
  });
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Model connections", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Catalog unavailable");
  failed = false;
  await dialog.getByRole("button", { name: "Retry loading", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "DeepSeek", exact: true })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("capability guidance moved from Agent behavior to Research tools", async ({ page }, testInfo) => {
  const obsoleteRequests: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/(settings\/(extensions)|agent-profiles)/.test(request.url())) obsoleteRequests.push(request.url());
  });
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Agent behavior", exact: true }).click();
  await expect(dialog.locator("summary").filter({ hasText: "Built-in tools" })).toHaveCount(0);
  await expect(dialog.getByRole("tab", { name: "Extensions", exact: true })).toHaveCount(0);
  await expect(dialog.getByText("Installed Extensions", { exact: true })).toHaveCount(0);
  expect(await dialog.getByRole("tabpanel").evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  const violations = (await new AxeBuilder({ page }).include('dialog[open], [role="dialog"]').analyze()).violations.filter((item) => item.impact === "critical" || item.impact === "serious");
  expect(violations).toEqual([]);
  await dialog.screenshot({ path: testInfo.outputPath("agent-behavior.png"), animations: "disabled" });
  for (const name of ["Skills", "MCP connectors", "Project environment", "Agent Capabilities"]) {
    await expect(dialog.getByRole("tab", { name, exact: true })).toHaveCount(0);
  }
  await page.goto("/tools?section=environment");
  await expect(page.getByRole("heading", { name: "Built-in tools", exact: true })).toBeVisible();
  await expect(page.getByText(/no Pi extension installation is required/)).toBeVisible();
  expect(obsoleteRequests).toEqual([]);
});

test("native web search settings save provider credentials and switches @accessibility", async ({ page }, testInfo) => {
  let settings = { search_enabled: true, fetch_enabled: true, provider: "auto", api_keys: {} as Record<string, boolean> };
  const writes: Array<Record<string, unknown>> = [];
  await page.route("**/api/settings/web-access", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON(); writes.push(body);
      settings = { ...settings, ...body, api_keys: { ...settings.api_keys, ...Object.fromEntries(Object.entries(body.api_keys ?? {}).map(([name, key]) => [name, Boolean(key)])) } };
    }
    await route.fulfill({ json: { ok: true, web_access: settings, session_replacements: [] } });
  });
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Web access", exact: true }).click();
  await expect(dialog.getByRole("switch", { name: "Enable web search" })).toBeChecked();
  await dialog.getByRole("button", { name: /^Search provider:/ }).click();
  await page.getByRole("menuitemradio", { name: "Brave", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  await dialog.getByRole("switch", { name: "Enable web search" }).uncheck();
  await expect.poll(() => writes.length).toBe(2);
  await dialog.getByLabel("API key", { exact: true }).fill("fixture-key");
  expect(writes).toHaveLength(2);
  await dialog.getByRole("button", { name: "Update API key", exact: true }).click();
  await expect(dialog.getByText("Settings saved", { exact: true })).toBeVisible();
  expect(writes).toEqual([
    { search_enabled: true, fetch_enabled: true, provider: "brave" },
    { search_enabled: false, fetch_enabled: true, provider: "brave" },
    { api_keys: { brave: "fixture-key" } },
  ]);
  await expect(dialog.getByLabel("API key", { exact: true })).toHaveValue("");
  expect(await dialog.getByRole("tabpanel").evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  const violations = (await new AxeBuilder({ page }).include('dialog[open], [role="dialog"]').analyze()).violations.filter(item => item.impact === "critical" || item.impact === "serious");
  expect(violations).toEqual([]);
  await dialog.screenshot({ path: testInfo.outputPath("web-search-settings.png"), animations: "disabled" });
});


test("settings switches autosave and expose only applicable controls", async ({ page }) => {
  let web = { search_enabled: true, fetch_enabled: true, provider: "brave", api_keys: {} };
  let compaction = true;
  await page.route("**/api/settings/config*", route => route.fulfill({
    json: { ...FIXTURES.config, compaction_enabled: compaction },
  }));
  await page.route("**/api/settings/compaction*", route => {
    compaction = route.request().postDataJSON().enabled;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/settings/web-access", route => {
    if (route.request().method() === "PUT") web = { ...web, ...route.request().postDataJSON() };
    return route.fulfill({ json: { ok: true, web_access: web, session_replacements: [] } });
  });
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog.getByRole("tab", { name: "Agent Capabilities", exact: true })).toHaveCount(0);
  const webTab = dialog.getByRole("tab", { name: "Web access", exact: true });
  await openSettingsTab(dialog, "Web access");
  await dialog.getByRole("switch", { name: "Enable web search", exact: true }).uncheck();
  await expect(dialog.getByLabel("API key", { exact: true })).toBeVisible();
  await dialog.getByRole("switch", { name: "Enable webpage and PDF reading", exact: true }).uncheck();
  await expect(dialog.getByLabel("API key", { exact: true })).toHaveCount(0);
  await openSettingsTab(dialog, "Agent behavior");
  const compact = dialog.getByRole("switch", { name: "Automatic compaction", exact: true });
  await compact.uncheck();
  await expect(dialog.getByRole("slider")).toHaveCount(0);
  await expect(dialog.getByRole("status").filter({ hasText: /^Settings saved$/ })).toBeVisible();
  await openSettingsTab(dialog, "Web access");
  await expect(dialog.getByRole("switch", { name: "Enable web search", exact: true })).not.toBeChecked();
  await expect(dialog.getByRole("switch", { name: "Enable webpage and PDF reading", exact: true })).not.toBeChecked();
  await expect(webTab.locator('[title="Unsaved changes"]')).toHaveCount(0);
  expect(web).toMatchObject({ search_enabled: false, fetch_enabled: false });
  await openSettingsTab(dialog, "Agent behavior");
  await expect(compact).not.toBeChecked();
});
