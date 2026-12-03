import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { FIXTURES, VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

test("model control keeps both values visible and switches between exclusive flyouts", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light", "Exercise the responsive widths in one desktop browser");
  const selection = { model: "deepseek/deepseek-reasoner", thinking: "high" };
  await page.route("**/api/model-selection/default", (route) => route.fulfill({ json: { scope: "default", selection } }));
  await page.route("**/api/settings/config*", (route) => route.fulfill({ json: { ...FIXTURES.config, ...selection } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/model-selection*`, (route) => route.fulfill({ json: { scope: "session", session_id: VISUAL_SESSION, selection } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/state*`, (route) => route.fulfill({ json: { ...FIXTURES.sessionState, ...selection } }));
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  const trigger = page.getByRole("button", { name: "Select model and thinking level and view context", exact: true });
  for (const width of [1440, 1024, 768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(trigger.getByText("deepseek-reasoner", { exact: true })).toBeVisible();
    await expect(trigger.getByText("High", { exact: true })).toBeVisible();
    const triggerBox = await trigger.boundingBox();
    const effortBox = await trigger.getByText("High", { exact: true }).boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(effortBox).not.toBeNull();
    expect(effortBox!.x + effortBox!.width).toBeLessThanOrEqual(triggerBox!.x + triggerBox!.width);
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await trigger.click();
  await page.getByRole("menuitem", { name: /^Model/ }).click();
  await expect(page.getByRole("textbox", { name: "Search models" })).toBeVisible();
  const selectedModel = page.getByRole("menuitemradio", { name: "deepseek-reasoner", exact: true });
  const otherModel = page.getByRole("menuitemradio", { name: "deepseek-chat", exact: true });
  await expect(selectedModel).toHaveAttribute("aria-checked", "true");
  await expect(selectedModel.locator(".astryx-dropdown-menu-radio")).toHaveCSS("display", "none");
  await expect(selectedModel.locator(".lucide-check")).toBeVisible();
  await expect(otherModel).toHaveAttribute("aria-checked", "false");
  await expect(otherModel.locator(".lucide-check")).toHaveCount(0);
  expect((await selectedModel.locator(".lucide-check").boundingBox())!.x).toBeGreaterThan(
    (await selectedModel.boundingBox())!.x + (await selectedModel.boundingBox())!.width / 2,
  );
  await page.getByRole("menuitem", { name: /^Effort/ }).click();
  const selectedEffort = page.getByRole("menuitemradio", { name: "High", exact: true });
  await expect(selectedEffort).toHaveAttribute("aria-checked", "true");
  await expect(selectedEffort.locator(".astryx-dropdown-menu-radio")).toHaveCSS("display", "none");
  await expect(selectedEffort.locator(".lucide-check")).toBeVisible();
  expect((await selectedEffort.locator(".lucide-check").boundingBox())!.x).toBeGreaterThan(
    (await selectedEffort.boundingBox())!.x + (await selectedEffort.boundingBox())!.width / 2,
  );
  const otherEffort = page.getByRole("menuitemradio", { name: "Low", exact: true });
  await expect(otherEffort).toHaveAttribute("aria-checked", "false");
  await expect(otherEffort.locator(".lucide-check")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Search models" })).toBeHidden();
  await expect(page.getByRole("menu")).toHaveCount(2); // root plus the active Effort submenu
});
