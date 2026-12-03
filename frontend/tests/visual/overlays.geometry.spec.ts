/** Overlay geometry (UI-03/04/05/02): gaps, flipping, scroll reachability, sheets.
 *  Runs once at the two viewports the design specifies; the suite doubles as the
 *  regression net for the shared anchored-overlay adapter. */
import type { Locator, Page } from "@playwright/test";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { FIXTURES, VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

type PreviewWindow = Window & { questionSources: EventSource[] };
const previewCallId = "overlay-question-tool";
const previewRequestId = "overlay-question-request";

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "geometry is viewport-independent; run once");
  await page.setViewportSize({ width: 1440, height: 1000 });
});

function box(locator: Locator) {
  return locator.boundingBox().then((value) => value!);
}

async function openSettingsGeneral(page: Page) {
  await page.goto("/settings");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.locator('[role="tablist"]:visible, [aria-label="Back to settings"]:visible').first().waitFor();
  await dialog.getByRole("tab", { name: "General & appearance", exact: true }).click();
  return dialog;
}

async function settleBoxes(anchor: Locator, surface: Locator) {
  let previous = "";
  let stableReads = 0;
  await expect
    .poll(async () => {
      const animating = await surface.evaluate((el) => {
        const popover = el.closest("[popover]");
        const targets = popover && popover !== el ? [el, popover] : [el];
        return targets.some((node) =>
          node.getAnimations().some((animation) => animation.playState === "running"),
        );
      });
      if (animating) {
        previous = "";
        stableReads = 0;
        return false;
      }
      const a = await anchor.boundingBox();
      const s = await surface.boundingBox();
      if (!a || !s) {
        previous = "";
        stableReads = 0;
        return false;
      }
      const key = `${Math.round(a.x * 2)},${Math.round(a.y * 2)}:${Math.round(s.x * 2)},${Math.round(s.y * 2)},${Math.round(s.width * 2)},${Math.round(s.height * 2)}`;
      if (key === previous) {
        stableReads += 1;
      } else {
        previous = key;
        stableReads = 1;
      }
      return stableReads >= 2;
    })
    .toBe(true);
}

async function emitQuestion(page: Page) {
  const question = "Which analysis should we run next?";
  await page.evaluate(({ session, callId, requestId, question }) => {
    const source = (window as unknown as PreviewWindow).questionSources.find((item) => item.url.includes(`/sessions/${session}/events`));
    if (!source) throw new Error("Session event stream missing");
    const events = [
      {
        type: "questionnaire.asked",
        toolCallId: callId,
        questions: [
          {
            question,
            header: "Analysis",
            multiSelect: false,
            options: [
              { label: "Differential expression (Recommended)", description: "Compare treatment and control.", preview: "### Analysis plan\n" + "\n- Compare treatment groups.\n".repeat(40) },
              { label: "Metabolic network modelling", description: "Explore flux changes." },
            ],
          },
        ],
      },
      { type: "interaction.requested", requestId, toolCallId: callId, questionnaire: true, method: "input", title: "Analysis" },
    ];
    for (const event of events) source.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ sessionId: session, ...event }) }));
  }, { session: VISUAL_SESSION, callId: previewCallId, requestId: previewRequestId, question });
  await expect(page.getByRole("region", { name: question })).toBeVisible();
  return question;
}

test("@accessibility settings select surfaces sit beside their trigger and fit the free space", async ({ page }) => {
  const dialog = await openSettingsGeneral(page);
  const trigger = dialog.getByRole("button", { name: /^Language: / });
  await trigger.click();
  const surface = page.getByRole("menu", { name: "Language", exact: true });
  await expect(surface).toBeVisible();
  await settleBoxes(trigger, surface);

  const triggerBox = await box(trigger);
  const surfaceBox = await box(surface);
  // G1: row selects align their end edge with the trigger's end edge.
  expect(Math.abs(surfaceBox.x + surfaceBox.width - (triggerBox.x + triggerBox.width))).toBeLessThanOrEqual(1);
  // G2: the menu sits below the trigger with Astryx's 4px offset, not glued to it.
  const gap = surfaceBox.y - (triggerBox.y + triggerBox.height);
  expect(gap).toBeGreaterThanOrEqual(3);
  expect(gap).toBeLessThanOrEqual(5);
  expect(surfaceBox.y + surfaceBox.height).toBeLessThanOrEqual(1000 - 8);
  expect(surfaceBox.height).toBeLessThanOrEqual(22 * 16 + 1);

  // The last option stays reachable by scrolling the menu itself (row selects
  // scroll on the surface; searchable selects scroll an inner list).
  const list = (await surface.locator("div.overflow-y-auto").count()) > 0 ? surface.locator("div.overflow-y-auto").last() : surface;
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const lastOption = surface.getByRole("menuitemradio").last();
  await expect(lastOption).toBeInViewport();
  const lastBox = await box(lastOption);
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(surfaceBox.y + surfaceBox.height + 1);
});

test("@accessibility a trigger near the bottom flips the menu above it at 1024x620", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 620 });
  const dialog = await openSettingsGeneral(page);
  const panel = dialog.getByRole("tabpanel");
  await panel.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const trigger = dialog.getByRole("button", { name: /^File tree position: / });
  await trigger.click();
  const surface = page.getByRole("menu", { name: "File tree position", exact: true });
  await expect(surface).toBeVisible();
  await settleBoxes(trigger, surface);

  const triggerBox = await box(trigger);
  const surfaceBox = await box(surface);
  // G3: not enough room below -> the whole surface sits above the trigger.
  expect(surfaceBox.y + surfaceBox.height).toBeLessThanOrEqual(triggerBox.y);
  expect(triggerBox.y - (surfaceBox.y + surfaceBox.height)).toBeGreaterThanOrEqual(3);
  expect(triggerBox.y - (surfaceBox.y + surfaceBox.height)).toBeLessThanOrEqual(5);
  expect(surfaceBox.y).toBeGreaterThanOrEqual(8);
  expect(surfaceBox.y + surfaceBox.height).toBeLessThanOrEqual(620 - 8);
});

test("@accessibility composer model menu and its submenu keep Astryx 4px offsets", async ({ page }) => {
  await page.route("**/api/model-selection/default", (route) => route.fulfill({ json: { scope: "default", selection: { model: "deepseek/deepseek-chat", thinking: "off" } } }));
  await page.route("**/api/settings/config*", (route) => route.fulfill({ json: { ...FIXTURES.config, model: "deepseek/deepseek-chat", thinking: "off" } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/model-selection*`, (route) => route.fulfill({ json: { scope: "session", session_id: VISUAL_SESSION, selection: { model: "deepseek/deepseek-chat", thinking: "off" } } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/state*`, (route) => route.fulfill({ json: { ...FIXTURES.sessionState, model: "deepseek/deepseek-chat", thinking: "off" } }));
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  const composer = page.getByRole("button", { name: "Select model and thinking level and view context", exact: true });
  await composer.click();
  const root = page.getByRole("menu", { name: "Select model and thinking level and view context", exact: true });
  await expect(root).toBeVisible();
  await settleBoxes(composer, root);

  const triggerBox = await box(composer);
  const rootBox = await box(root);
  // G4: root opens above with Astryx's 4px offset.
  expect(triggerBox.y - (rootBox.y + rootBox.height)).toBeGreaterThanOrEqual(3);
  expect(triggerBox.y - (rootBox.y + rootBox.height)).toBeLessThanOrEqual(5);
  expect(rootBox.height).toBeLessThanOrEqual(triggerBox.y - 8);

  await page.getByRole("menuitem", { name: /^Model/ }).click();
  const submenu = page.locator('[data-astryx-submenu-regions="flyout"]').last();
  await expect(submenu).toBeVisible();
  await settleBoxes(root, submenu);

  const rowBox = (await page.getByRole("menuitem", { name: /^Model/ }).boundingBox())!;
  let submenuBox = await box(submenu);
  const clearance = Math.max(
    submenuBox.x - (rootBox.x + rootBox.width),
    rootBox.x - (submenuBox.x + submenuBox.width),
  );
  // G4: the flyout clears the trigger row by Astryx's 4px submenu offset (plus root menu padding) and stays on screen.
  expect(clearance).toBeGreaterThanOrEqual(0);
  expect(clearance).toBeLessThanOrEqual(12);
  expect(submenuBox.y).toBeLessThanOrEqual(rowBox.y + 8);
  expect(submenuBox.y + submenuBox.height).toBeGreaterThanOrEqual(rowBox.y + rowBox.height - 2);
  expect(submenuBox.y).toBeGreaterThanOrEqual(8);
  expect(submenuBox.y + submenuBox.height).toBeLessThanOrEqual(1000 - 8);

  await page.setViewportSize({ width: 1024, height: 620 });
  await settleBoxes(root, submenu);
  const narrowRootBox = await box(root);
  const narrowRowBox = (await page.getByRole("menuitem", { name: /^Model/ }).boundingBox())!;
  submenuBox = await box(submenu);
  const narrowClearance = Math.max(
    submenuBox.x - (narrowRootBox.x + narrowRootBox.width),
    narrowRootBox.x - (submenuBox.x + submenuBox.width),
  );
  expect(narrowClearance).toBeGreaterThanOrEqual(0);
  expect(narrowClearance).toBeLessThanOrEqual(12);
  expect(submenuBox.x).toBeGreaterThanOrEqual(8);
  expect(submenuBox.x + submenuBox.width).toBeLessThanOrEqual(1024 - 8);
  expect(submenuBox.y).toBeGreaterThanOrEqual(8);
  expect(submenuBox.y + submenuBox.height).toBeLessThanOrEqual(620 - 8);
  expect(submenuBox.y).toBeLessThanOrEqual(narrowRowBox.y + 8);
  expect(submenuBox.y + submenuBox.height).toBeGreaterThanOrEqual(narrowRowBox.y + narrowRowBox.height - 2);

  await page.keyboard.press("Escape");
  await expect(submenu).toBeHidden();
  await expect(root).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(root).toBeHidden();
  // Astryx keeps a closed surface mounted as an empty, hidden popover; only a
  // visible open layer means an overlay is still on screen.
  await expect(page.locator("[popover]:popover-open:visible")).toHaveCount(0);
});

test("@accessibility questionnaire preview opens 4px above its trigger and scrolls its long body", async ({ page }) => {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    (window as unknown as PreviewWindow).questionSources = [];
    window.EventSource = class extends Native {
      constructor(url: string | URL, options?: EventSourceInit) { super(url, options); (window as unknown as PreviewWindow).questionSources.push(this); }
    };
  });
  await page.goto(workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`));
  await expect(page.getByRole("heading", { name: "Shikimate pathway analysis" })).toBeVisible();
  const question = await emitQuestion(page);
  const form = page.getByRole("region", { name: question });
  await page.getByRole("radio", { name: /Differential expression/ }).click();
  const trigger = page.getByRole("button", { name: /Preview Differential expression/ });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: /Preview Differential expression/ });
  await expect(dialog).toBeVisible();
  await settleBoxes(trigger, dialog);

  const triggerBox = await box(trigger);
  const dialogBox = await box(dialog);
  // G5: the card clears the trigger with the 4px offset and stays on screen.
  expect(triggerBox.y - (dialogBox.y + dialogBox.height)).toBeGreaterThanOrEqual(3);
  expect(triggerBox.y - (dialogBox.y + dialogBox.height)).toBeLessThanOrEqual(5);
  expect(dialogBox.y).toBeGreaterThanOrEqual(8);
  expect(dialogBox.x).toBeGreaterThanOrEqual(8);
  expect(dialogBox.x + dialogBox.width).toBeLessThanOrEqual(1440 - 8);
  expect(dialogBox.height).toBeLessThanOrEqual(360 + 1);
  expect((await form.boundingBox())!.height).toBeGreaterThan(0);

  const scroller = dialog.locator("div.overflow-y-auto").last();
  const scrollable = await scroller.evaluate((element) => element.scrollHeight > element.clientHeight + 1);
  expect(scrollable).toBe(true);
  await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("@accessibility memory editor docks at the bottom on a phone and keeps the draft after resize", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const record = {
    id: "visual-memory-1",
    scope: "project",
    kind: "finding",
    title: "Visual memory record",
    body: "Keeps the overlay geometry honest.",
    status: "approved",
    reviewStatus: "approved",
    revision: 1,
    contentHash: "hash",
    ownerId: "local-owner",
    projectId: "project-id",
    origin: "agent_tool",
    evidenceLevel: "observed",
    reviewRequired: false,
    createdAt: 1755000000000,
    updatedAt: 1755000000000,
    sources: [],
  };
  await page.route("**/api/memory/**", (route) => route.fulfill({ json: { records: [], proposals: [], total: 0, page: 1, totalPages: 1 } }));
  await page.route(/\/api\/memory\/records(\?|$)/, (route) => route.fulfill({ json: { records: [record], proposals: [], total: 1, page: 1, totalPages: 1 } }));
  await page.goto(workspaceRoute(VISUAL_CWD, "/memory"));
  await expect(page.getByRole("heading", { name: "Visual memory record" })).toBeVisible();
  await page.getByRole("button", { name: /More actions: Visual memory record/ }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: /Edit memory: Visual memory record/ });
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate((el) => getComputedStyle(el).transform)).toMatch(/^(none|matrix\(1, 0, 0, 1, 0, 0\))$/);
  const docked = await box(dialog);
  // G6: bottom sheet spans the phone width and the bottom edge.
  expect(Math.abs(docked.width - 375)).toBeLessThanOrEqual(1);
  expect(Math.abs(docked.y + docked.height - 812)).toBeLessThanOrEqual(1);
  // G6: the sheet is full-width and docked, but keeps the dialog's top corners.
  await expect(dialog).toHaveCSS("border-top-left-radius", "16px");
  await expect(dialog).toHaveCSS("border-top-right-radius", "16px");
  await expect(dialog).toHaveCSS("border-bottom-left-radius", "0px");
  const title = dialog.getByRole("textbox", { name: "Title", exact: true });
  await title.fill("Visual memory record draft");

  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(dialog).toBeVisible();
  await expect(title).toHaveValue("Visual memory record draft");
  await expect
    .poll(async () => {
      const resized = await dialog.boundingBox();
      return resized ? resized.width : 0;
    })
    .toBeLessThanOrEqual(760);
  // Back on the desktop dialog none of the sheet overrides remain: every corner
  // falls back to the dialog's own radius (top and bottom pairs match).
  const corners = await dialog.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomLeftRadius, style.borderBottomRightRadius];
  });
  for (const radius of corners) expect(Number.parseFloat(radius)).toBeGreaterThan(0);
  expect(corners[0]).toBe(corners[1]);
  expect(corners[2]).toBe(corners[3]);
});
