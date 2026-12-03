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
  await page.getByRole("menuitem", { name: /^Effort/ }).click();
  await expect(page.getByRole("menuitemradio", { name: "High", exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Search models" })).toBeHidden();
  await expect(page.getByRole("menu")).toHaveCount(2); // root plus the active Effort submenu
});
