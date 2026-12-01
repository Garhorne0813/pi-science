/** Dialog header geometry (#293 r6, item 15).
 *
 *  The three dialogs that render Astryx `DialogHeader` on a zero-padded Dialog
 *  (memory editor, project modal, approval dialog) must keep the header inside
 *  the card: title 20/28/600 at 14/16, close box 32×32 at 12/8, divider 15px
 *  under the title, header padding 20/16/20/16. A busy memory dialog hides the
 *  close button and keeps its title and divider in place.
 *
 *  Runs once at the two viewports the design specifies; the suite is the
 *  regression net for `DialogHeaderInset`. */
import type { Locator, Page } from "@playwright/test";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

type Box = { x: number; y: number; width: number; height: number };

type HeaderGeometry = {
  dialog: Box;
  border: { top: number; right: number; bottom: number; left: number };
  header: Box | null;
  headerPadding: { top: number; right: number; bottom: number; left: number } | null;
  title: Box | null;
  titleStyle: { fontSize: number; lineHeight: number; fontWeight: number };
  close: Box | null;
  closeRadius: number;
  radiusToken: number;
  icon: Box | null;
  divider: Box | null;
  dividerCount: number;
  closeCount: number;
};

const VIEWPORTS = [
  { name: "desktop", width: 1024, height: 620 },
  { name: "narrow", width: 375, height: 812 },
] as const;

test.beforeEach(async ({ page: _page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "geometry is viewport-independent; run once");
});

function expectNear(actual: number | null | undefined, expected: number | null | undefined, label: string, tolerance = 1) {
  if (actual == null || expected == null) throw new Error(`${label}: missing geometry`);
  expect(
    Math.abs(actual - expected),
    `${label}: expected ${expected}±${tolerance}, got ${actual}`,
  ).toBeLessThanOrEqual(tolerance);
}

async function settle(dialog: Locator) {
  await dialog.waitFor({ state: "visible" });
  await expect
    .poll(async () => {
      const first = await dialog.boundingBox();
      await dialog.page().waitForTimeout(80);
      const second = await dialog.boundingBox();
      return Boolean(
        first &&
          second &&
          Math.abs(first.width - second.width) < 0.01 &&
          Math.abs(first.height - second.height) < 0.01 &&
          Math.abs(first.x - second.x) < 0.01 &&
          Math.abs(first.y - second.y) < 0.01,
      );
    }, { timeout: 5000 })
    .toBe(true);
}

function readHeader(dialog: Locator): Promise<HeaderGeometry> {
  return dialog.evaluate((element) => {
    const rect = (node: Element | null) => {
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    };
    const root = element as HTMLElement;
    const rootStyle = getComputedStyle(root);
    const dividers = Array.from(root.querySelectorAll('[data-divider="true"]'));
    const headerDividers = dividers.filter((node) => node.querySelector("h2") != null);
    const divider = headerDividers[0] ?? null;
    const inner = divider?.firstElementChild as HTMLElement | null;
    const innerStyle = inner ? getComputedStyle(inner) : null;
    const title = root.querySelector("h2");
    const titleStyle = title ? getComputedStyle(title) : null;
    const close = root.querySelector<HTMLElement>('button[aria-label="Close"]');
    const px = (value: string | undefined) => (value ? Number.parseFloat(value) : 0);
    const length = (value: string) => {
      const amount = px(value);
      return value.trim().endsWith("rem")
        ? amount * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
        : amount;
    };
    return {
      dialog: rect(root)!,
      border: {
        top: px(rootStyle.borderTopWidth),
        right: px(rootStyle.borderRightWidth),
        bottom: px(rootStyle.borderBottomWidth),
        left: px(rootStyle.borderLeftWidth),
      },
      header: rect(divider),
      headerPadding: innerStyle
        ? {
            top: px(innerStyle.paddingTop),
            right: px(innerStyle.paddingRight),
            bottom: px(innerStyle.paddingBottom),
            left: px(innerStyle.paddingLeft),
          }
        : null,
      title: rect(title),
      titleStyle: titleStyle
        ? {
            fontSize: px(titleStyle.fontSize),
            lineHeight: px(titleStyle.lineHeight),
            fontWeight: Number(titleStyle.fontWeight),
          }
        : { fontSize: 0, lineHeight: 0, fontWeight: 0 },
      close: rect(close),
      closeRadius: close ? px(getComputedStyle(close).borderTopLeftRadius) : 0,
      radiusToken: close ? length(getComputedStyle(close).getPropertyValue("--radius-element")) : 0,
      icon: rect(close?.querySelector("svg") ?? null),
      divider: rect(divider),
      dividerCount: headerDividers.length,
      closeCount: root.querySelectorAll('button[aria-label="Close"]').length,
    };
  });
}

/** Asserts the header sits inside the card at the Astryx DialogHeader metrics. */
async function expectHeaderGeometry(page: Page, name: string, lines: 1 | 2) {
  const dialog = page.getByRole("dialog", { name });
  await settle(dialog);
  const g = await readHeader(dialog);
  const content = {
    left: g.dialog.x + g.border.left,
    top: g.dialog.y + g.border.top,
    right: g.dialog.x + g.dialog.width - g.border.right,
  };

  expect(g.dividerCount, "one header divider").toBe(1);
  expect(g.closeCount, "exactly one close button").toBe(1);
  expectNear(g.titleStyle.fontSize, 20, "title font-size", 0.01);
  expectNear(g.titleStyle.lineHeight, 28, "title line-height", 0.01);
  expectNear(g.titleStyle.fontWeight, 600, "title font-weight", 0.01);
  expectNear(g.title?.height, 28 * lines, "title height");

  expectNear(g.title?.x, content.left + 16, "title left inset");
  expectNear(g.title?.y, content.top + 14, "title top inset");
  expectNear(g.close?.y, content.top + 12, "close top inset");
  expectNear(g.close?.width, 32, "close box width");
  expectNear(g.close?.height, 32, "close box height");
  // Radius comes from the theme's `--radius-element` token (10px in Pi-Science).
  expectNear(g.closeRadius, g.radiusToken, "close box radius", 0.01);
  expectNear(g.icon?.width, 16, "close icon width");
  expectNear(g.icon?.height, 16, "close icon height");

  const closeRight = g.close ? g.close.x + g.close.width : null;
  expectNear(closeRight == null ? null : content.right - closeRight, 8, "close right inset");
  const closeCenterY = g.close ? g.close.y + g.close.height / 2 : null;
  expectNear(closeCenterY, (g.title?.y ?? 0) + g.titleStyle.lineHeight / 2, "close optical center");

  // The header must not overflow the card, and the divider sits 15px under the title.
  const titleBottom = g.title ? g.title.y + g.title.height : null;
  const dividerY = g.header ? g.header.y + g.header.height : null;
  expectNear(dividerY == null || titleBottom == null ? null : dividerY - titleBottom, 15, "divider gap");
  expectNear(dividerY == null ? null : dividerY - content.top, 25 + Math.max(28 * lines + 4, 32), "header height");
  expect(g.title?.y ?? 0).toBeGreaterThanOrEqual(content.top - 0.5);
  expect(g.title?.x ?? 0).toBeGreaterThanOrEqual(content.left - 0.5);
  expect(titleBottom ?? 0).toBeLessThanOrEqual((dividerY ?? 0) + 0.5);
  expect((g.close?.y ?? 0) + (g.close?.height ?? 0)).toBeLessThanOrEqual((dividerY ?? 0) + 0.5);
  expect(closeRight ?? 0).toBeLessThanOrEqual(content.right + 0.5);

  // The inset is what keeps the negative DialogHeader offsets inside the card.
  expect(g.headerPadding, "header padding").not.toBeNull();
  expectNear(g.headerPadding?.top, 20, "header padding-top");
  expectNear(g.headerPadding?.left, 16, "header padding-left");
  expectNear(g.headerPadding?.bottom, 20, "header padding-bottom");
  expectNear(g.headerPadding?.right, 16, "header padding-right");

  return g;
}

test("memory editor header stays inside the card", async ({ page }) => {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
    await page.getByRole("button", { name: "Create memory" }).first().click();
    const g = await expectHeaderGeometry(page, "Create memory", 1);
    if (viewport.name === "narrow") {
      // Compact memory editor is a bottom sheet: full width, flush with the viewport.
      expectNear(g.dialog.width, viewport.width, "sheet width");
      expectNear(g.dialog.y + g.dialog.height, viewport.height, "sheet bottom");
    }
  }
});

test("project modal header stays inside the card", async ({ page }) => {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/");
    await page.getByRole("button", { name: "New workspace" }).first().click();
    await expectHeaderGeometry(page, "Create project", 1);
  }
});

test("approval dialog header stays inside the card", async ({ page }) => {
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
    await page.getByRole("button", { name: /^Approval mode/ }).click();
    await page.getByRole("menuitem", { name: "Full access" }).click();
    await expectHeaderGeometry(page, "Enable full access for this conversation?", 2);
  }
});

test("busy memory dialog blocks dismissal and keeps its header in place", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 620 });
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  await page.getByRole("button", { name: "Create memory" }).first().click();
  const idle = await expectHeaderGeometry(page, "Create memory", 1);

  const dialog = page.getByRole("dialog", { name: "Create memory" });
  await dialog.getByLabel("Title", { exact: true }).fill("Header geometry");
  await dialog.getByLabel("Body", { exact: true }).fill("Saving must not move the header.");
  let finishSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => { finishSave = resolve; });
  await page.route("**/api/memory/records**", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await pendingSave;
    await route.fulfill({ status: 201, json: { record: { id: "visual-memory" } } });
  });

  // Astryx exposes required dialogs as alertdialogs.
  const busyDialog = page.getByRole("alertdialog", { name: "Create memory" });
  try {
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(busyDialog.getByRole("button", { name: /Saving/ })).toBeDisabled();
    await settle(busyDialog);
    const busy = await readHeader(busyDialog);
    await expect(busyDialog.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
    expect(busy.closeCount, "busy close button count").toBe(0);
    await page.keyboard.press("Escape");
    await expect(busyDialog).toBeVisible();
    expect(busy.dividerCount, "busy divider count").toBe(1);
    for (const key of ["x", "y"] as const) {
      expectNear(busy.title?.[key], idle.title?.[key], `busy title ${key}`, 0.5);
      expectNear(busy.header?.[key], idle.header?.[key], `busy header ${key}`, 0.5);
    }
    expect(busy.headerPadding).toEqual(idle.headerPadding);
    expectNear(
      busy.header ? busy.header.y + busy.header.height : null,
      idle.header ? idle.header.y + idle.header.height : null,
      "busy divider y",
      0.5,
    );
  } finally {
    finishSave();
  }
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
});
