import { test, expect, type Page } from "@playwright/test";
import { waitForConversationSettled } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

const root = `/workspace/${encodeURIComponent(VISUAL_CWD)}`;
const PANEL = "#workspace-context-panel";
const TOGGLE = /^(Expand|Collapse) sidebar$/;
const KNOWLEDGE = /^Research memory/;

async function mockToolInventory(page: Page) {
  await page.route("**/api/settings/subagents?*", (route) => route.fulfill({
    json: { agents: [{ name: "reviewer", path: ".pi/agents/reviewer.md" }] },
  }));
  await page.route("**/api/settings/skills?*", (route) => route.fulfill({
    json: {
      configured: true,
      workspaces: [VISUAL_CWD],
      skills: [
        { skill_id: "literature-review", name: "Literature review", enabled: true, source: "builtin", effective: true, runtime_discoverable: true, validation: { valid: true } },
        { skill_id: "protein-structure", name: "Protein structure analysis", enabled: false, source: "project", workspace: VISUAL_CWD, effective: true, runtime_discoverable: true, validation: { valid: false } },
      ],
    },
  }));
  await page.route("**/api/mcp/connectors*", (route) => route.fulfill({
    json: { connectors: [{ connector_id: "mcp-1", runtime_state: "ready", config_state: "valid", error: null }] },
  }));
  await page.route("**/api/environments/workspace*", (route) => route.fulfill({
    json: { revision_id: "rev-1", display_name: "Python 3.11", ready: true },
  }));
  await page.route("**/api/environments", (route) => route.fulfill({
    json: { environments: [{ revision_id: "rev-1", display_name: "Python 3.11", status: "ready" }] },
  }));
}

test("desktop sidebar presents one stable navigation column", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "tablet"].includes(testInfo.project.name), "Desktop sidebar coverage");
  await page.goto(`${root}/memory`);
  const panel = page.locator(PANEL);
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", { name: "Switch project" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "New research" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Files", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: KNOWLEDGE })).toHaveAttribute("aria-current", "page");
  await expect(panel.getByRole("link", { name: "Executions", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("searchbox")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.locator("[data-workspace-rail-slot]")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("sidebar-expanded.png") });
});

test("collapsed sidebar restores focus and the same conversation state", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Desktop interaction coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await waitForConversationSettled(page);
  const panel = page.locator(PANEL);
  await expect(page.getByRole("button", { name: "Data analysis notes", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expect(panel).toHaveAttribute("hidden");
  const expand = page.getByRole("button", { name: "Expand sidebar", exact: true });
  await expect(expand).toBeFocused();
  await expand.click();
  await expect(panel).toBeVisible();
  await expect(page.getByRole("button", { name: "Data analysis notes", exact: true })).toBeVisible();
});

test("conversation actions remain keyboard operable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Desktop conversation coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await waitForConversationSettled(page);
  const trigger = page.getByRole("button", { name: "Manage research: Markdown rendering demo" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Rename research" })).toBeFocused();
  for (const name of ["Regenerate research title with AI", "Fork research", "Delete research"]) {
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name })).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  // Clicking the trigger while open closes it cleanly; dragging off the trigger
  // on pointerdown (no click generated) must not swallow the next real click.
  await trigger.click();
  await expect(page.getByRole("menu")).toBeVisible();
  const box = await trigger.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width + 80, box!.y + box!.height + 80);
  await page.mouse.up();
  // The drag may or may not light-dismiss the popover. Either way the next
  // real click must not be swallowed by a stale suppression flag.
  if (await page.getByRole("menu").count()) {
    await trigger.click();
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
  await trigger.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("research memory toggles back to its source research and the file tree stays contextual", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Desktop navigation coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  const panel = page.locator(PANEL);
  const memory = panel.getByRole("button", { name: KNOWLEDGE });
  await expect(panel.locator("[aria-current=page]")).toHaveCount(1);
  await expect(panel.getByRole("button", { name: "Markdown rendering demo", exact: true })).toHaveAttribute("aria-current", "page");

  await memory.click();
  await expect(page).toHaveURL(new RegExp(`${root}/memory$`));
  await expect(memory).toHaveAttribute("aria-current", "page");
  await expect(panel.getByRole("button", { name: "Markdown rendering demo", exact: true })).not.toHaveAttribute("aria-current", "page");

  await memory.click();
  await expect(page).toHaveURL(new RegExp(`${root}/session/${VISUAL_SESSION}$`));
  await expect(panel.getByRole("button", { name: "Markdown rendering demo", exact: true })).toHaveAttribute("aria-current", "page");

  await page.getByRole("button", { name: "Show file tree", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${root}/session/${VISUAL_SESSION}$`));
  await expect(page.getByRole("region", { name: "Workspace file tree" })).toBeVisible();
});

test("research tools opens capability managers and returns to the source research", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Desktop tools coverage");
  await mockToolInventory(page);

  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await waitForConversationSettled(page);
  const panel = page.locator(PANEL);

  await panel.getByRole("button", { name: "Research tools", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${root}/tools$`));
  await expect(page.getByRole("heading", { name: "Research tools", exact: true })).toBeVisible();
  await expect(page.getByText("4 of 4 tools")).toBeVisible();

  const rail = page.locator("[data-tool-rail]");
  await expect(rail.getByRole("button", { name: /Project Subagents/ })).toContainText("1 defined");
  await expect(rail.getByRole("button", { name: /Skills/ })).toContainText("1/2 enabled · 1 attention");
  await expect(rail.getByRole("button", { name: /MCP connectors/ })).toContainText("1 configured");
  await expect(rail.getByRole("button", { name: /Project environment/ })).toContainText("Bound: Python 3.11");

  const search = page.getByRole("searchbox", { name: "Search tool categories" });
  const cards = page.locator("[data-tool-cards]");
  await search.fill("connector");
  await expect(page.getByText("1 of 4 tools")).toBeVisible();
  await expect(cards.getByRole("button", { name: /MCP connectors/ })).toBeVisible();
  await expect(cards.getByRole("button", { name: /Project Subagents/ })).toHaveCount(0);
  await search.fill("");
  await cards.getByRole("button", { name: "Manage skills" }).click();
  await expect(page).toHaveURL(new RegExp(`${root}/tools\\?section=skills$`));
  await expect(page.getByText("Literature review").first()).toBeVisible();

  await panel.getByRole("button", { name: "Research tools", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${root}/session/${VISUAL_SESSION}$`));
});

test("tools switch between rail and chips as the content column narrows", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "desktop-dark"].includes(testInfo.project.name), "Desktop container-query coverage");
  await mockToolInventory(page);
  await page.goto(`${root}/tools`);
  await expect(page.getByRole("heading", { name: "Research tools", exact: true })).toBeVisible();

  const rail = page.locator("aside[data-tool-rail]");
  const chips = page.locator("[data-tool-chips]");
  await expect(rail).toBeVisible();
  await expect(chips).toBeHidden();

  await page.getByRole("button", { name: "Show file tree", exact: true }).click();
  await expect(page.getByRole("region", { name: "Workspace file tree" })).toBeVisible();
  await expect(rail).toBeHidden();
  await expect(chips).toBeVisible();
});

test("narrow tools keep chips and cards inside the viewport", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Narrow tools coverage");
  await mockToolInventory(page);
  await page.goto(`${root}/tools?section=overview`);
  await expect(page.locator("aside[data-tool-rail]")).toBeHidden();
  const chips = page.locator("[data-tool-chips]");
  await expect(chips).toBeVisible();
  await expect(chips.getByRole("button", { name: /Skills/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test("new research keeps the sidebar available and opens a durable blank route", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Desktop new-research coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await page.getByRole("button", { name: "New research", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${root}/new$`));
  await expect(page.locator(PANEL)).toBeVisible();
});

test("mobile page navigation closes the context drawer", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile navigation coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  const expand = page.getByRole("button", { name: "Expand sidebar", exact: true });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expand.click();
  const panel = page.locator(PANEL);
  await expect(panel).toBeFocused();
  await panel.getByRole("button", { name: KNOWLEDGE }).click();
  await expect(page).toHaveURL(new RegExp(`${root}/memory$`));
  await expect(panel).toHaveAttribute("hidden");
  await expect(page.getByRole("button", { name: "Expand sidebar", exact: true })).toBeVisible();
});

test("mobile drawer closes on the shade and Escape", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile drawer coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  const panel = page.locator(PANEL);
  const expand = page.getByRole("button", { name: "Expand sidebar", exact: true });
  await expand.click();
  const shade = page.locator("[data-context-panel-shade]");
  await expect(shade).toBeVisible();
  const box = await shade.boundingBox();
  await shade.click({ position: { x: box!.width - 6, y: 40 } });
  await expect(panel).toHaveAttribute("hidden");
  await expect(expand).toBeFocused();
  await expand.click();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveAttribute("hidden");
  await expect(expand).toBeFocused();
});

test("sidebar switches from a mobile overlay to a desktop column at 768px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Breakpoint boundary");
  await page.setViewportSize({ width: 767, height: 900 });
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  const panel = page.locator(PANEL);
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(element => getComputedStyle(element).position)).toBe("absolute");
  expect(await panel.evaluate(element => getComputedStyle(element).left)).toBe("0px");
  await page.setViewportSize({ width: 768, height: 900 });
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(element => getComputedStyle(element).position)).toBe("relative");
});

test("navigation controls fit supported sidebar widths and short windows", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Desktop sizing coverage");
  await page.setViewportSize({ width: 1280, height: 600 });
  for (const width of [220, 320, 420]) {
    await page.addInitScript((nextWidth) => {
      localStorage.setItem("pi-science.sidebar.width", JSON.stringify(nextWidth));
    }, width);
    await page.goto(`${root}/session/${VISUAL_SESSION}`);
    const panel = page.locator(PANEL);
    const panelBox = (await panel.boundingBox())!;
    expect(Math.abs(panelBox.width - width)).toBeLessThanOrEqual(1);
    for (const [role, name] of [["button", "New research"], ["button", KNOWLEDGE], ["button", "Settings"]] as const) {
      const box = await panel.getByRole(role, { name, exact: true }).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(panelBox.x - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(panelBox.x + panelBox.width + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(600);
    }
  }
});

test("mobile sidebar exposes Settings through the drawer", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile settings coverage");
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await page.getByRole("button", { name: TOGGLE, exact: true }).click();
  const settings = page.locator(PANEL).getByRole("button", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await settings.click();
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
});
