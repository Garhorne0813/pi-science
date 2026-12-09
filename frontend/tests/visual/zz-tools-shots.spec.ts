import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test, waitForConversationSettled, workspaceRoute } from "./fixtures/app.fixture";
import { FIXED_NOW, VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

const outDir = path.join(process.env.ORCA_CHAT_SCRATCH_DIR ?? path.resolve("tests/visual/.artifacts"), "research-tools-shots");
mkdirSync(outDir, { recursive: true });

async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(outDir, name), animations: "disabled", caret: "hide" });
}

const now = Date.parse(FIXED_NOW);
const skills = [
  {
    skill_id: "literature-review",
    name: "Literature review",
    description: "Search, screen, and summarize scientific literature.",
    enabled: true,
    source: "builtin",
    writable: false,
    effective: true,
    runtime_discoverable: true,
    validation: { valid: true },
    requirements: [{ name: "python", optional: false, version: null }],
  },
  {
    skill_id: "protein-structure",
    name: "Protein structure analysis",
    description: "Inspect, annotate, and export PDB structures.",
    enabled: false,
    source: "project",
    workspace: VISUAL_CWD,
    writable: true,
    effective: false,
    runtime_discoverable: true,
    validation: { valid: true },
    requirements: [],
  },
];

async function mockToolsData(page: Page) {
  await page.route("**/api/settings/skills*", (route) => route.fulfill({ json: { configured: true, skills, workspaces: [VISUAL_CWD] } }));
  await page.route("**/api/mcp/connectors*", (route) => route.fulfill({ json: { connectors: [] } }));
  await page.route("**/api/environments/workspace*", (route) => route.fulfill({ json: { revision_id: null } }));
  await page.route("**/api/environments", (route) => route.fulfill({ json: { environments: [] } }));
}

async function openTools(page: Page) {
  await mockToolsData(page);
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await waitForConversationSettled(page);
  await page.locator("#workspace-context-panel").getByRole("button", { name: "Research tools", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Research tools", exact: true })).toBeVisible();
}

test.describe("research tools screenshots", () => {
  test("overview and capability managers", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-light", "desktop-light shot only");
    await openTools(page);
    await shot(page, "tools-overview.png");

    await page.getByRole("button", { name: /Project Subagents/ }).click();
    await expect(page.getByRole("button", { name: "All research tools" })).toBeVisible();
    await expect(page.getByText("Inspect project subagents and the configuration guidance for delegating work.")).toBeVisible();
    await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
    await shot(page, "tools-agents.png");

    await page.getByRole("button", { name: "All research tools" }).click();
    await page.getByRole("button", { name: /Skills/ }).click();
    await expect(page.getByRole("button", { name: "All research tools" })).toBeVisible();
    await expect(page.getByText("Literature review").first()).toBeVisible();
    await shot(page, "tools-skills.png");

    await page.getByRole("button", { name: "All research tools" }).click();
    await page.getByRole("button", { name: /MCP connectors/ }).click();
    await expect(page.getByRole("button", { name: "All research tools" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add connector" })).toBeVisible();
    await shot(page, "tools-mcp.png");

    await page.getByRole("button", { name: "All research tools" }).click();
    await page.getByRole("button", { name: /Project environment/ }).click();
    await expect(page.getByRole("button", { name: "All research tools" })).toBeVisible();
    await expect(page.getByText("Built-in tools")).toBeVisible();
    await shot(page, "tools-environment.png");
  });

  test("mobile overview and drawer", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "mobile shot only");
    await mockToolsData(page);
    await page.goto(workspaceRoute(VISUAL_CWD, "/tools"));
    await expect(page.getByRole("heading", { name: "Research tools", exact: true })).toBeVisible();
    await shot(page, "tools-mobile.png");

    await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
    await expect(page.locator("#workspace-context-panel")).toBeVisible();
    await shot(page, "tools-mobile-drawer.png");
  });
});
