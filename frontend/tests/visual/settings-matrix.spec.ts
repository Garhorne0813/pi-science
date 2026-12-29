import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD } from "./fixtures/data.mjs";

const pages = [
  { id: "general", ready: "button[aria-pressed]" },
  { id: "models", ready: "[data-provider-actions]" },
  { id: "agent", ready: "#compaction-threshold" },
  { id: "memory", ready: '[role="switch"]' },
  { id: "progress", ready: 'input[type="range"]' },
  { id: "web-search", ready: 'input[type="password"]' },
  { id: "host-grants", ready: 'input[placeholder="/path/to/folder"]' },
  { id: "network", ready: 'input[maxlength="8192"]' },
  { id: "compute", ready: 'input[placeholder="compute.example.org"]' },
] as const;

const longAddress = `https://${"research-storage-".repeat(3)}data.example.org:443`;

async function captureAnalysisScope(page: Page, panel: Locator, screenshotPath: string) {
  const scope = panel.getByRole("button", {
    name: /^(Applies to|适用范围):.*Bash.*Notebook.*Jobs/,
  });
  await expect(scope).toHaveText(/^(Analysis|分析执行)$/);
  await expect(panel.getByRole("textbox")).toHaveAccessibleDescription(/IPv4/);
  await scope.click();
  await expect(
    page.getByRole("menuitemradio", { name: /Bash.*Notebook.*Jobs/, checked: true }),
  ).toBeVisible();
  await page.screenshot({ path: screenshotPath, animations: "disabled" });
  await page.keyboard.press("Escape");
}

test.beforeEach(async ({ page }, testInfo) => {
  // This suite supplies its own screen sizes and theme combinations.
  test.skip(
    testInfo.project.name !== "desktop-light",
    "Settings matrix runs once per combination.",
  );
  await page.route("**/api/settings/execution-permissions*", (route) =>
    route.fulfill({
      json: { global: { bash: true }, project: { notebook: true } },
    }),
  );
  await page.route("**/api/settings/web-access", (route) =>
    route.fulfill({
      json: {
        web_access: {
          search_enabled: true,
          fetch_enabled: true,
          provider: "brave",
          api_keys: { brave: true },
        },
      },
    }),
  );
  await page.route("**/api/settings/host-grants?*", (route) =>
    route.fulfill({
      json: {
        workspaceKey: "fixture-workspace",
        revision: 1,
        grants: [{ path: "/srv/research/workspace-data", mode: "rw" }],
        configured: [{ path: "/srv/research/reference", mode: "ro" }],
      },
    }),
  );
  await page.route("**/api/settings/network", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 400,
          json: { error: "Fixture network policy rejected this address" },
        })
      : route.fulfill({
          json: {
            revision: 1,
            defaultsVersion: 2,
            rules: [
              { domain: "data.example.org", profile: "analysis", decision: "allow" },
              { domain: longAddress, profile: "mcp", decision: "deny" },
            ],
            profiles: {
              analysis: {
                defaultDomains: ["pypi.org", "api.crossref.org"],
                allowedDomains: ["data.example.org"],
                deniedDomains: [],
              },
              mcp: {
                defaultDomains: ["github.com"],
                allowedDomains: [],
                deniedDomains: [longAddress],
              },
            },
          },
        }),
  );
  await page.route("**/api/compute/machines?*", (route) =>
    route.fulfill({
      json: {
        machines: [
          {
            label: "Lab cluster",
            host: "compute.example.org",
            user: "research",
            port: 22,
            identity_file: "~/.ssh/id_ed25519",
            scheduler: "slurm",
            auth_method: "key",
          },
        ],
      },
    }),
  );
  await page.route("**/api/settings/progress", (route) => route.fulfill({ json: {} }));
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]) {
  for (const locale of ["en", "zh-Hans"]) {
    for (const theme of ["light", "dark"] as const) {
      test(`${viewport.width}×${viewport.height} ${locale} ${theme} @accessibility`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: theme });
        await page.addInitScript(
          ({ locale, theme }) => {
            localStorage.setItem("pi-science.locale", JSON.stringify(locale));
            localStorage.setItem("pi-science.theme", JSON.stringify(theme));
          },
          { locale, theme },
        );

        await page.goto(workspaceRoute(VISUAL_CWD, "/settings?section=general"));
        const dialog = page.getByRole("dialog");
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(dialog.getByRole("tab")).toHaveCount(pages.length);
        await page.evaluate(() => document.fonts.ready);
        const frame = (await dialog.boundingBox())!;
        expect(frame.height).toBeLessThanOrEqual(721);
        expect(
          await dialog.getByRole("tab").evaluateAll((tabs) =>
            tabs.map((tab) => {
              const label = tab.querySelector("span")!;
              return (
                label.scrollWidth <= label.clientWidth + 1 &&
                label.getBoundingClientRect().height <=
                  parseFloat(getComputedStyle(label).lineHeight) + 1
              );
            }),
          ),
        ).toEqual(Array(pages.length).fill(true));

        for (const { id, ready } of pages) {
          await test.step(id, async () => {
            const tab = dialog.locator(`#settings-tab-${id}`);
            await tab.click();
            const panel = dialog.getByRole("tabpanel");
            await expect(tab).toHaveAttribute("aria-selected", "true");
            await expect(panel.locator(ready).first()).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            await expect
              .poll(() => panel.evaluate((element) => element.scrollWidth - element.clientWidth))
              .toBeLessThanOrEqual(1);
            if (id === "general") {
              const metrics = await panel.locator(".settings-row button").evaluateAll((buttons) =>
                buttons.map((button) => {
                  const value = button.querySelector("span")!;
                  return {
                    edge: button.getBoundingClientRect().right,
                    fits: value.scrollWidth <= value.clientWidth + 1,
                  };
                }),
              );
              expect(metrics).toHaveLength(3);
              for (const metric of metrics) {
                expect(metric.fits).toBe(true);
                expect(Math.abs(metric.edge - metrics[0].edge)).toBeLessThanOrEqual(1);
              }
              const palette = await dialog
                .locator(".settings-frame")
                .evaluate((root) => [
                  getComputedStyle(root).backgroundColor,
                  getComputedStyle(root.querySelector("aside")!).backgroundColor,
                  getComputedStyle(root.querySelector(".settings-field")!).backgroundColor,
                ]);
              expect(new Set(palette).size).toBe(3);
            }
            if (id === "progress") {
              const variants = await panel
                .locator("[data-orb-variant]")
                .evaluateAll((orbs) => orbs.map((orb) => orb.getAttribute("data-orb-variant")));
              expect(new Set(variants).size).toBe(3);
            }
            if (id === "network") {
              const form = panel.getByRole("form");
              const fields = await form
                .locator("button, input")
                .evaluateAll((controls) =>
                  controls.map((control) => control.getBoundingClientRect().bottom),
                );
              expect(fields).toHaveLength(4);
              for (const bottom of fields)
                expect(Math.abs(bottom - fields[0])).toBeLessThanOrEqual(1);
            }
            await page.screenshot({
              path: testInfo.outputPath(`${id}.png`),
              animations: "disabled",
            });
            // The middle viewport audits each locale and theme. The other
            // sizes add geometry coverage without repeating the same axe scan.
            if (viewport.width === 1440) {
              const violations = (
                await new AxeBuilder({ page }).include("dialog[open]").analyze()
              ).violations.filter(
                (violation) => violation.impact === "critical" || violation.impact === "serious",
              );
              expect
                .soft(
                  violations.map(({ id, nodes }) => ({
                    id,
                    targets: nodes.map((node) => node.target),
                  })),
                  id,
                )
                .toEqual([]);
            }

            const scrolled = await panel.evaluate((element) => {
              element.scrollTop = element.scrollHeight;
              return element.scrollTop > 1;
            });
            if (scrolled) {
              await expect(panel.getByRole("heading", { level: 1 })).toBeInViewport();
              await page.screenshot({
                path: testInfo.outputPath(`${id}-end.png`),
                animations: "disabled",
              });
            }
            if (id === "models" && viewport.width === 1440) {
              await panel.getByRole("button", { name: "DeepSeek", exact: true }).click();
              await expect(
                panel.getByRole("region").getByText("DeepSeek Chat", { exact: true }),
              ).toBeVisible();
              await page.screenshot({
                path: testInfo.outputPath("models-configured.png"),
                animations: "disabled",
              });
            }
            if (id === "network" && viewport.width === 1440) {
              await captureAnalysisScope(page, panel, testInfo.outputPath("network-scope.png"));
              await panel.locator("details").last().locator("summary").click();
              const savedAddress = panel.getByText(longAddress, { exact: true }).last();
              await expect(savedAddress).toBeVisible();
              expect(
                await savedAddress.evaluate(
                  (element) => element.scrollWidth <= element.clientWidth + 1,
                ),
              ).toBe(true);
              await page.screenshot({
                path: testInfo.outputPath("network-policy.png"),
                animations: "disabled",
              });
              await panel.getByRole("textbox").fill("https://test.example.org");
              await panel
                .getByRole("form")
                .getByRole("button", { name: /^(Save permission|保存权限)$/ })
                .click();
              await expect(panel.getByRole("alert")).toHaveText(
                "Fixture network policy rejected this address",
              );
              await page.screenshot({
                path: testInfo.outputPath("network-error.png"),
                animations: "disabled",
              });
            }
            if (id === "compute") {
              const input = panel.locator("#compute-identity");
              await input.focus();
              const field = (await input.boundingBox())!;
              const header = (await panel.locator("header").first().boundingBox())!;
              expect(field.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
              const port = (await panel.locator("#compute-port").boundingBox())!;
              expect(port.width).toBeLessThan(field.width);
              expect(Math.abs(field.x + field.width - (port.x + port.width))).toBeLessThanOrEqual(
                1,
              );
            }
          });
        }
        if (viewport.width === 1440) {
          await test.step("mobile network rules", async () => {
            await page.setViewportSize({ width: 390, height: 844 });
            await page.goto(workspaceRoute(VISUAL_CWD, "/settings?section=network"));
            const panel = page.getByRole("tabpanel");
            await expect(panel.getByRole("textbox")).toBeVisible();
            await page.evaluate(() => document.fonts.ready);
            await captureAnalysisScope(
              page,
              panel,
              testInfo.outputPath("mobile-network-scope.png"),
            );
            await panel.locator("details").last().locator("summary").click();
            const address = panel.getByText(longAddress, { exact: true }).last();
            await address.scrollIntoViewIfNeeded();
            expect(
              await address.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
            ).toBe(true);
            await page.screenshot({
              path: testInfo.outputPath("mobile-network-policy.png"),
              animations: "disabled",
            });
          });
        }
      });
    }
  }
}
