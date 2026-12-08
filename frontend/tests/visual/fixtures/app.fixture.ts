/** Shared Playwright fixture for the visual regression suite.
 *
 *  - Freezes wall-clock time for the page so relative timestamps in the UI
 *    are deterministic.
 *  - Applies the persisted theme from the project config (colorScheme alone
 *    does not switch the app: Pi-Science's theme is user-controlled and
 *    defaults to light).
 *  - Turns any uncaught page error into a test failure so screenshots never
 *    paper over a crash.
 */

import { test as base, expect, type Locator } from "@playwright/test";
import { FIXED_NOW, VISUAL_ACTIVITY_SESSION, VISUAL_CWD, VISUAL_SESSION } from "./data.mjs";

export const test = base.extend({
  page: async ({ page }, commit, testInfo) => {
    await page.clock.setFixedTime(new Date(FIXED_NOW));
    // Seed the fixture session names so the first-message naming backfill
    // cannot win a race with the sessions list and change the conversation
    // header between runs. The names match the mock server's session fixture.
    await page.addInitScript(({ names }) => {
      try {
        window.localStorage.setItem("pi-science.session-names", JSON.stringify(names));
      } catch {
        // storage unavailable (privacy mode) — the app falls back to the list
      }
    }, {
      names: {
        [`${VISUAL_CWD}\0${VISUAL_SESSION}`]: "Markdown rendering demo",
        [`${VISUAL_CWD}\0${VISUAL_ACTIVITY_SESSION}`]: "Data analysis notes",
      },
    });
    const colorScheme = testInfo.project.use.colorScheme;
    if (colorScheme === "dark") {
      await page.addInitScript(() => {
        try {
          window.localStorage.setItem("pi-science.theme", JSON.stringify("dark"));
        } catch {
          // storage unavailable (privacy mode) — fall back to light
        }
      });
    }
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await commit(page);
    expect(pageErrors, "uncaught page errors during the visual test").toEqual([]);
  },
});

export { expect } from "@playwright/test";

export async function selectSettingsSection(dialog: Locator, name: string) {
  const back = dialog.getByRole("button", { name: "Back to settings", exact: true });
  if (await back.isVisible()) await back.click();
  await dialog.getByRole("tab", { name, exact: true }).click();
}

/** Wait for webfonts before capturing: @fontsource ships font-display: swap,
 *  so a screenshot taken mid-load would capture fallback metrics and drift
 *  between runs. */
export async function screenshot(page: import("@playwright/test").Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  await expect(page).toHaveScreenshot(name);
}

/** Wait until the settled conversation thread of the populated demo
 *  workspace has fully rendered: the fixture user message, the completed turn
 *  summary, the assistant markdown (heading, table, code block), the artifact
 *  strip and the composer out of the "settling" phase.
 *
 *  The turn summary replaces the earlier standalone bash tool-card probe. The
 *  activity surface aggregates tool events, so a per-tool button is no longer
 *  rendered; the completed duration is a stronger settling signal because it
 *  only appears once the turn has a final duration.
 *
 *  Workspace-root routes auto-navigate into the most recent session, so the
 *  sidebar/inspector specs would otherwise race the message load and capture
 *  a half-empty thread. Only used on the populated VISUAL_CWD; the landing
 *  cwd is session-free and must never wait for a session here. */
export async function waitForConversationSettled(page: import("@playwright/test").Page) {
  await expect(page.getByRole("heading", { name: "Shikimate pathway analysis" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Completed · 1m00s\. Total turn duration: 1m00s$/ })).toBeVisible();
  await expect(page.getByRole("table")).toBeVisible();
  await expect(page.locator("pre code").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /report\.md/ }).first()).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toBeVisible();
}

/** Workspace route helper — the cwd is always URL-encoded in the path. */
export function workspaceRoute(cwd: string, suffix = ""): string {
  return `/workspace/${encodeURIComponent(cwd)}${suffix}`;
}
