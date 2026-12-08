import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures/app.fixture";
import type { ExecutionRecord } from "@pi-science/contracts";
import { VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

const root = `/workspace/${encodeURIComponent(VISUAL_CWD)}`;
const other = "visual-session-2";
const startingConversation = "Markdown rendering demo";
const otherConversation = "Data analysis notes";
const picker = (page: Page) => page.getByRole("button", { name: /^Conversation:/ });

async function selectConversation(page: Page, name: string) {
  await picker(page).click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
}
const record = (index: number): ExecutionRecord => ({
  schema_version: 1, execution_id: `exec-${index}`, kind: "tool", surface: "pi",
  status: index === 0 ? "failed" : index === 1 ? "cancelled" : "succeeded",
  workspace_id: VISUAL_CWD, producer: "fixture-observer",
  created_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  started_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  ended_at: new Date(Date.UTC(2026, 0, 1, 0, index, 90)).toISOString(),
  correlation: { session_id: other },
  request: { tool: "analyze", title: `Analysis ${index}`, input: { source: `analysis-${index}` } },
  result: index === 0 ? { error: "Recorded failure", exit_code: 1 } : {},
  runtime: { model: "fixture" },
  files: { read: [], written: [] }, artifacts: [],
});
const historical = Array.from({ length: 125 }, (_, index) => record(index)).reverse();
const labLog = `Recorded tool output\n${"long-output".repeat(1_000)}${"\ncontinued".repeat(80)}`;

async function installRuns(page: Page, records = historical) {
  const requests: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/executions")) requests.push(url);
  });
  await page.route("**/api/executions?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const scoped = records.filter((run) => run.correlation.session_id === params.get("session_id"));
    const search = params.get("search");
    const filtered = scoped.filter((run) =>
      (!search || JSON.stringify(run.request).includes(search)) &&
      (params.get("only_errors") !== "true" || run.status === "failed"),
    );
    const limit = Number(params.get("limit") ?? 100);
    const offset = Number(params.get("offset") ?? 0);
    const status_counts: Record<string, number> = {};
    for (const run of scoped) status_counts[run.status] = (status_counts[run.status] ?? 0) + 1;
    return route.fulfill({ json: { executions: filtered.slice(offset, offset + limit), total: scoped.length, filtered_total: filtered.length, status_counts, offset, limit } });
  });
  await page.route("**/api/executions/*/logs?*", (route) => route.fulfill({ json: { stdout: labLog, stderr: "Recorded stderr", source: "preview", complete: false } }));
  await page.route(/\/api\/executions\/[^/]+\?/, (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1);
    const execution = records.find((run) => run.execution_id === id);
    return route.fulfill({ status: execution ? 200 : 404, json: execution ?? { error: "Execution not found" } });
  });
  return requests;
}

test("conversation-scoped history, append pagination, and inline evidence @accessibility", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "desktop-dark", "mobile"].includes(testInfo.project.name), "Light, dark, and narrow-screen coverage");
  const requests = await installRuns(page);
  const otherSessionRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(`/api/sessions/${other}/`)) otherSessionRequests.push(pathname);
  });
  await page.goto(`${root}/session/${VISUAL_SESSION}?view=runs`);
  await expect(page.getByText("No executions to show")).toBeVisible();
  await expect(picker(page)).toHaveText(startingConversation);
  expect(new Set(requests.filter((url) => url.pathname === "/api/executions").map((url) => url.searchParams.get("session_id")))).toEqual(new Set([VISUAL_SESSION]));

  await selectConversation(page, otherConversation);
  await expect(page.getByText("125 recorded executions")).toBeVisible();
  expect(otherSessionRequests).toEqual([]);
  await expect(page.getByRole("button", { name: /Analysis 124/ })).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("region", { name: "Execution details" })).toHaveCount(0);

  const heading = page.getByRole("heading", { name: "Executions", exact: true });
  const search = page.getByRole("searchbox", { name: "Search executions" });
  const firstRun = page.getByRole("button", { name: /Analysis 124/ });
  const headingTop = await heading.evaluate((el) => el.getBoundingClientRect().top);
  const searchTop = await search.evaluate((el) => el.getBoundingClientRect().top);
  await firstRun.hover();
  const rowTop = await firstRun.evaluate((el) => el.getBoundingClientRect().top);
  await page.mouse.wheel(0, 220);
  await expect.poll(() => firstRun.evaluate((el) => el.getBoundingClientRect().top)).toBeLessThan(rowTop - 100);
  expect(await heading.evaluate((el) => el.getBoundingClientRect().top)).toBe(headingTop);
  expect(await search.evaluate((el) => el.getBoundingClientRect().top)).toBe(searchTop);

  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByRole("button", { name: /Analysis 25\b/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Analysis 124/ })).toBeAttached();
  await search.fill("analysis-0");
  const filters = page.getByRole("group", { name: "Filter executions" });
  await expect(filters.getByRole("button", { name: "All executions" })).toHaveAttribute("aria-pressed", "true");
  const errors = filters.getByRole("button", { name: "Only errors" });
  await errors.press("Enter");
  await expect(errors).toHaveAttribute("aria-pressed", "true");
  expect(requests.some((url) => url.pathname.endsWith("/logs"))).toBe(false);
  await page.getByRole("button", { name: /Analysis 0\b/ }).click();

  const detail = page.getByRole("region", { name: "Execution details" });
  await expect(detail.getByText("Incomplete log · Recorded preview")).toBeVisible();
  await expect(detail.getByRole("button", { name: "Copy stdout" })).toBeVisible();
  await expect.poll(() => detail.getByLabel("stdout", { exact: true }).evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  const results = await new AxeBuilder({ page }).analyze();
  expect(results.violations.filter((v) => v.impact === "critical" || v.impact === "serious")).toEqual([]);

  await page.getByRole("link", { name: "Back to conversation" }).click();
  await expect(page).toHaveURL(`${root}/session/${VISUAL_SESSION}`);
});

test("an explicit historical run opens in its actual session and remains unique after loading its page", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Deep-link coverage");
  const requests = await installRuns(page);
  await page.goto(`${root}/runs?session_id=${VISUAL_SESSION}&execution=exec-0`);
  const detail = page.getByRole("region", { name: "Execution details" });
  await expect(detail).toBeVisible();
  await expect(page.getByRole("button", { name: /Analysis 0\b/ })).toHaveAttribute("aria-expanded", "true");
  await expect(picker(page)).toHaveText(otherConversation);
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByRole("button", { name: /Analysis 25\b/ })).toBeVisible();
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Analysis 0\b/ })).toHaveCount(1);
  expect(requests.filter((url) => url.pathname === "/api/executions").every((url) => url.searchParams.get("session_id") === other)).toBe(true);
});

test("file provenance links straight to a historical execution", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Provenance entry coverage");
  await installRuns(page);
  const path = "analysis/report.md";
  await page.route("**/api/provenance/versions/**", (route) => route.fulfill({
    json: { path, versions: [{ path, version: 2, ts: 1_760_000_000, tool: "analyze", sessionId: other, executionId: "exec-0", content: "Captured evidence" }] },
  }));
  await page.goto(`${root}/session/${VISUAL_SESSION}`);
  await page.locator("#workspace-context-panel").getByRole("button", { name: "Files", exact: true }).click();
  const tree = page.getByRole("region", { name: "Workspace file tree" });
  await tree.getByRole("button", { name: "analysis", exact: true }).click();
  await tree.getByRole("button", { name: "report.md", exact: true }).click();
  await page.getByRole("button", { name: "More file actions" }).click();
  await page.getByRole("menuitem", { name: "Version history", exact: true }).click();
  await page.getByRole("button", { name: "exec-0", exact: true }).click();
  await expect(page).toHaveURL(`${root}/runs?execution=exec-0`);
  await expect(picker(page)).toHaveText(otherConversation);
  await expect(page.getByRole("region", { name: "Execution details" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Analysis 0\b/ })).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("link", { name: "Back to conversation" }).click();
  await expect(page).toHaveURL(`${root}/session/${VISUAL_SESSION}`);
});

test("Ask Agent opens the owning conversation with its original draft and no send", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Draft and navigation coverage");
  await installRuns(page);
  const prompts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/prompt")) prompts.push(request.url());
  });
  const composer = page.getByRole("combobox", { name: "Message", exact: true });
  await page.goto(`${root}/session/${other}`);
  await composer.fill("B's unsent draft");
  await page.getByRole("button", { name: "1 failed execution in this session" }).click();
  await expect(page.getByRole("heading", { name: "Executions", exact: true })).toBeVisible();
  await selectConversation(page, startingConversation);
  await page.getByRole("link", { name: "Back to conversation" }).click();
  await expect(composer).toHaveValue("B's unsent draft");

  // Move from B to A without a reload so the existing draft remains in memory.
  await page.getByRole("button", { name: "Markdown rendering demo", exact: true }).click();
  await expect(page).toHaveURL(`${root}/session/${VISUAL_SESSION}`);
  // Wait for the composer to bind to A's empty draft before typing; the URL
  // can change a frame before React re-renders the composer's draft key.
  await expect(composer).toHaveValue("");
  await composer.fill("A's unsent draft");
  await page.getByRole("button", { name: "0 executions in this session" }).click();
  await selectConversation(page, otherConversation);
  await expect(page.getByText("125 recorded executions")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search executions" }).fill("analysis-0");
  await page.getByRole("button", { name: /Analysis 0\b/ }).click();
  await expect(page.getByText("Incomplete log · Recorded preview")).toBeVisible();
  await page.getByRole("button", { name: "Ask Agent" }).click();
  await expect(page).toHaveURL(`${root}/session/${other}`);
  await expect(composer).toHaveValue(/^B's unsent draft\n\nPlease analyze[\s\S]+exec-0[\s\S]+Recorded failure/);
  expect(prompts).toEqual([]);
});

test("sessionless direct evidence with long command and log stays inside the viewport", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "mobile"].includes(testInfo.project.name), "Long evidence coverage");
  const long = `data:image/png;base64,${"iVBORw0KGgoAAAANSUhEUg".repeat(2_000)}`;
  const command = ["python", "draw.py", "--image", long];
  const run: ExecutionRecord = { ...record(0), kind: "job", correlation: {}, request: { command }, result: { output_preview: long } };
  const requests = await installRuns(page, [run]);
  await page.goto(`${root}/runs?execution=exec-0`);
  const detail = page.getByRole("region", { name: "Execution details" });
  await expect(detail.getByLabel("Recorded command", { exact: true })).toHaveText(`python draw.py --image '${long}'`);
  await expect(detail.getByLabel("stdout", { exact: true })).toContainText("Recorded tool output");
  await expect(detail.getByRole("button", { name: "Ask Agent" })).toHaveCount(0);
  expect(requests.some((url) => url.pathname === "/api/executions")).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
});

test("historical research archives are reachable from Memory", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Archive entry coverage");
  await page.goto(`${root}/memory`);
  const archiveRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/project/archives");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Historical research archives", exact: true }).click();
  await archiveRequest;
  await expect(page.getByRole("dialog", { name: "Historical research archives" })).toBeVisible();
});
