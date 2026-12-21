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
  const failure = page.getByRole("alert").filter({ hasText: "Could not load approval mode" });
  await expect(failure).toBeVisible();
  await expect(failure).toHaveCSS("font-size", "13px");
  // Measure both elements in the same layout frame: loading the rest of the
  // composer can move them between separate boundingBox() calls.
  await expect.poll(() => failure.evaluate((element) => {
    const composer = document.querySelector(".composer-container");
    if (!composer) return false;
    return element.getBoundingClientRect().bottom < composer.getBoundingClientRect().top;
  })).toBe(true);
  await expectNoSeriousViolations(page, "approval mode load failure");
});

test("Memory editor and destructive confirmation remain readable @accessibility", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "desktop-dark"].includes(testInfo.project.name), "checks both color schemes");
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  await page.getByRole("button", { name: "New memory", exact: true }).click();
  const body = page.getByRole("textbox", { name: "Body", exact: true });
  const editor = page.locator("form").filter({ has: body });
  await body.fill("Unsaved observation");
  await expectNoSeriousViolations(page, "Memory editor");

  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Unsaved changes" });
  const discard = dialog.getByRole("button", { name: "Discard changes", exact: true });
  await expect(discard).toBeVisible();
  await expectNoSeriousViolations(page, "destructive confirmation");

  // Resolve the real button colors against the dialog's surface, including
  // the translucent dark fill and Astryx's solid-color interaction overlay.
  const readContrast = () => discard.evaluate((button) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    const backgrounds: string[] = [];
    for (let element: Element | null = button; element; element = element.parentElement) {
      backgrounds.unshift(getComputedStyle(element).backgroundColor);
    }
    function paint(color: string) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    }
    function luminance() {
      const channels = context.getImageData(0, 0, 1, 1).data.slice(0, 3);
      const linear = Array.from(channels, (byte) => {
        const value = byte / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
    }
    backgrounds.forEach(paint);
    const style = getComputedStyle(button);
    const overlay = /^linear-gradient\((.+), \1\)$/.exec(style.backgroundImage)?.[1];
    if (overlay) paint(overlay);
    const background = luminance();
    paint(style.color);
    const foreground = luminance();
    return {
      ratio: (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05),
      overlay,
    };
  });
  const rest = await readContrast();
  expect(rest.ratio, "discard button text contrast at rest").toBeGreaterThanOrEqual(4.5);
  await discard.hover();
  const hover = await readContrast();
  expect(hover.overlay).toBeDefined();
  expect(hover.ratio, "discard button text contrast on hover").toBeGreaterThanOrEqual(4.5);
  await page.mouse.down();
  try {
    const pressed = await readContrast();
    expect(pressed.overlay).toBeDefined();
    expect(pressed.overlay).not.toBe(hover.overlay);
    expect(pressed.ratio, "discard button text contrast while pressed").toBeGreaterThanOrEqual(4.5);
  } finally {
    await page.mouse.move(0, 0);
    await page.mouse.up();
  }

  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(body).toHaveValue("Unsaved observation");
});
