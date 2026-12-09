import { expect, screenshot, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_ACTIVITY_SESSION, VISUAL_CWD } from "./fixtures/data.mjs";

test("file references stay scoped to their conversation and remain visible in the tree", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "One desktop baseline is sufficient for this focused workflow.");
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_ACTIVITY_SESSION}`));
  await expect(page.getByText("Validation recovered after one retry.")).toBeVisible();
  await page.getByRole("button", { name: "Show file tree", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/session/${VISUAL_ACTIVITY_SESSION}$`));

  const tree = page.getByRole("region", { name: "Workspace file tree" }).getByRole("tree");
  const readme = tree.getByRole("button", { name: "README.md" });
  await expect(readme).toBeVisible();
  await readme.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reference file" }).click();

  await tree.getByRole("button", { name: "data" }).click();
  const measurements = tree.getByRole("button", { name: "shikimate.csv" });
  await measurements.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reference file" }).click();

  await expect(readme).toHaveAttribute("data-referenced", "true");
  await expect(measurements).toHaveAttribute("data-referenced", "true");
  await expect(page.getByLabel("Remove reference README.md")).toBeVisible();
  await expect(page.getByLabel("Remove reference shikimate.csv")).toBeVisible();

  await readme.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Remove file reference" })).toBeVisible();
  await screenshot(page, "file-references.png");

});

for (const route of ["memory", "runs"]) {
  test(`@accessibility the Files panel on ${route} requires a conversation before adding references`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-light", "One browser project covers the route behavior.");
    await page.goto(workspaceRoute(VISUAL_CWD, `/${route}`));
    await page.getByRole("button", { name: "Show file tree", exact: true }).click();

    const tree = page.getByRole("region", { name: "Workspace file tree" }).getByRole("tree");
    const file = tree.getByRole("button", { name: "README.md" });
    await file.hover();
    const reference = tree.getByRole("button", { name: "Reference file", exact: true });
    await expect(reference).toBeDisabled();
    await expect(reference).toHaveAttribute("title", "Open a conversation to reference files");

    await file.click({ button: "right" });
    const menu = page.getByRole("menu", { name: "README.md" });
    await expect(menu.getByRole("menuitem", { name: "Open a conversation to reference files" })).toBeDisabled();
    await expect(menu.getByRole("menuitem", { name: "Copy path", exact: true })).toBeEnabled();
    await expect(file).not.toHaveAttribute("data-referenced", "true");
    await expect(page).toHaveURL(new RegExp(`/${route}$`));
  });
}
