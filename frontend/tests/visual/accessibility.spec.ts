/** Accessibility gate for the visual suite (tagged @accessibility).
 *
 *  Runs axe-core against the four core surfaces. Any critical/serious
 *  violation fails the run. No rule ids are exempted; the former
 *  `color-contrast` debt (accent/muted tokens below WCAG AA) and the
 *  `scrollable-region-focusable` code-block gap were fixed by the
 *  integration pass (accent-fill token split + muted text bump +
 *  focusable <pre>).
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

async function expectNoSeriousViolations(
  page: import("@playwright/test").Page,
  label: string,
) {
  // The workspace shell fades its context panel in over 200ms. While that
  // transition runs, axe composites the reduced opacity into its contrast math
  // and reports the settled text colour as a violation. Measure the settled
  // frame, not one mid-fade. The race keeps a non-terminating animation from
  // hanging the gate.
  await page.evaluate(() => Promise.race([
    Promise.all(
      document.getAnimations()
        .filter((animation) => animation.playState === "running")
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
    new Promise((resolve) => setTimeout(resolve, 1_000)),
  ]));
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === "critical" || violation.impact === "serious",
  );
  expect(
    serious,
    `${label}: unexpected critical/serious axe violations:\n`
    + serious.map((v) => `- ${v.id}: ${v.help} (${v.nodes.length} node(s))`).join("\n"),
  ).toEqual([]);
}

test("projects page has no serious axe violations @accessibility", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Your projects" }).getByRole("link", { name: "Open Visual Demo", exact: true })).toBeVisible();
  await expectNoSeriousViolations(page, "projects page");
});

test("workspace landing has no serious axe violations @accessibility", async ({ page }) => {
  await page.goto(workspaceRoute(VISUAL_CWD));
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toBeVisible();
  await expectNoSeriousViolations(page, "workspace landing");
});

test("conversation has no serious axe violations @accessibility", async ({ page }) => {
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await expect(page.getByRole("heading", { name: "Shikimate pathway analysis" })).toBeVisible();
  await expectNoSeriousViolations(page, "conversation");
});

test("settings dialog has no serious axe violations @accessibility", async ({ page }) => {
  // The workspace root redirects to this session and closes the mobile drawer.
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toBeVisible();
  const settings = page.getByRole("button", { name: "Settings" });
  if (!(await settings.isVisible())) {
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(settings).toBeVisible();
  }
  await settings.click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expectNoSeriousViolations(page, "settings dialog");
});

test("approval load errors remain readable @accessibility", async ({ page }) => {
  await page.route("**/api/sessions/*/approval-mode?*", (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ error: "Could not load approval mode" }),
  }));
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await expect(page.getByRole("alert").filter({ hasText: "Could not load approval mode" })).toBeVisible();
  await expectNoSeriousViolations(page, "approval mode load failure");
});
