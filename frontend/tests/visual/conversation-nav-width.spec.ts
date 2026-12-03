import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { FIXTURES, VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

test("conversation navigation previews size to content and still navigate", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light", "Exercise supported rail widths in one browser");
  const shortText = "Hi";
  const longText = `Long-message-${"x".repeat(110)}`;
  const originalUser = FIXTURES.history[0];
  const answer = FIXTURES.history.find((item) => item.role === "assistant")!;
  const messages = [
    { ...originalUser, id: "short", content: [{ type: "text", text: shortText }] },
    { ...answer, id: "first-answer" },
    { ...originalUser, id: "long", content: [{ type: "text", text: longText }] },
    { ...answer, id: "second-answer" },
  ];
  await page.route(`**/api/sessions/${VISUAL_SESSION}/messages/index*`, (route) => route.fulfill({ json: {
    messages: [{ id: "short", text: shortText, before: "0" }, { id: "long", text: longText, before: "1" }],
    snapshot_version: "nav-width",
  } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/messages?*`, (route) => route.fulfill({ json: {
    messages, next_cursor: null, has_more: false, snapshot_version: "nav-width",
  } }));
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  const rail = page.getByRole("navigation", { name: "Conversation", exact: true });
  const short = rail.getByRole("button", { name: shortText, exact: true });
  const long = rail.locator('[data-nav-id="long"]');
  const tooltip = page.getByRole("tooltip");
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(short).toBeVisible();
    await short.hover();
    await expect(tooltip).toHaveText(shortText);
    const shortBox = (await tooltip.boundingBox())!;
    expect(shortBox.width).toBeLessThan(100);
    await short.focus();
    await long.focus();
    await expect(tooltip).toHaveText(longText.slice(0, 120));
    const longBox = (await tooltip.boundingBox())!;
    expect(longBox.width).toBeGreaterThan(shortBox.width);
    expect(longBox.width).toBeLessThanOrEqual(320);
    expect(longBox.x).toBeGreaterThanOrEqual(0);
    expect(longBox.x + longBox.width).toBeLessThanOrEqual(width);
    await expect(tooltip.locator("p")).toHaveCSS("overflow-wrap", "anywhere");
    await expect(tooltip.locator("p")).toHaveCSS("-webkit-line-clamp", "3");
  }
  // Keep a preview focused while the viewport moves/resizes; its cap must use
  // the new anchor position without requiring another hover or focus event.
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(tooltip).toBeVisible();
  const resized = (await tooltip.boundingBox())!;
  expect(resized.x + resized.width).toBeLessThanOrEqual(1100);
  await short.click();
  await expect(short).toHaveAttribute("aria-current", "true");
  await expect(page.locator("#user-msg-short")).toBeInViewport();
});
