/** Conversation visual baselines: a settled conversation with a user bubble,
 *  a bash tool card, assistant markdown (headings, lists, tables, inline code,
 *  blockquote) and a code block with its toolbar. */

import type { Locator } from "@playwright/test";
import { expect, screenshot, test, waitForConversationSettled, workspaceRoute } from "./fixtures/app.fixture";
import { FIXTURES, VISUAL_CWD, VISUAL_SESSION } from "./fixtures/data.mjs";

const SESSION_ROUTE = workspaceRoute(VISUAL_CWD, `/session/${VISUAL_SESSION}`);

async function openSettledConversation(page: import("@playwright/test").Page) {
  await page.goto(SESSION_ROUTE);
  // The settled thread renders every fixture block: the assistant markdown
  // heading, the bash tool card, the table, the code block, the artifact
  // strip and the composer out of the "settling" phase.
  await waitForConversationSettled(page);
}

async function expectAlignedBlocks(page: import("@playwright/test").Page) {
  for (const selector of [".research-table", ".conversation-code"]) {
    const blocks = page.locator(`.conversation-slot .conversation-prose ${selector}`);
    await expect(blocks.first()).toBeVisible();
    const offsets = await blocks.evaluateAll(nodes => nodes.flatMap(block => {
      const column = block.closest(".conversation-prose")!.getBoundingClientRect();
      const rect = block.getBoundingClientRect();
      return [Math.abs(rect.left - column.left), Math.abs(rect.right - column.right)];
    }));
    expect(Math.max(...offsets), selector).toBeLessThanOrEqual(1);
  }
}

test("settled conversation with markdown, table, tool card and code block", async ({ page }) => {
  await openSettledConversation(page);
  // Scroll up as a reader would, pausing follow before expanding the trace.
  const scroller = page.locator(".conversation-scroller");
  async function scrollToStart() {
    await scroller.evaluate(node => {
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000, bubbles: true }));
      node.scrollTop = 0;
    });
    await expect.poll(() => scroller.evaluate(node => node.scrollTop)).toBe(0);
  }
  await scrollToStart();
  // The activity surface aggregates the turn's tool events behind one summary,
  // so expanding the summary is what reveals the bash tool row; opening the row
  // then shows its output in the baseline.
  await page.getByRole("button", { name: /^Completed · 1m00s\. Total turn duration: 1m00s$/ }).click();
  await page.getByRole("button", { name: /bash/i }).click();
  await expect(page.getByText("condition,value", { exact: false })).toBeVisible();
  await scrollToStart();
  await expect(page.getByRole("button", { name: /bash/i })).toBeInViewport();
  await screenshot(page, "conversation-settled.png");
});

test("user bubble and assistant content stay inside the thread column on narrow screens", async ({ page }) => {
  await openSettledConversation(page);
  await expectAlignedBlocks(page);
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth, `horizontal overflow ${overflow.scrollWidth} > ${overflow.innerWidth}`)
    .toBeLessThanOrEqual(overflow.innerWidth);
  await screenshot(page, "conversation-narrow.png");
});

test("conversation renders with the user message first and the artifact strip anchored to the turn", async ({ page }) => {
  await openSettledConversation(page);
  await expect(page.getByText(/shikimate pathway measurements/).first()).toBeVisible();
  const strip = page.getByRole("button", { name: /report\.md/ }).first();
  await expect(strip).toBeVisible();
});

test("quoting selected text in a user bubble does not widen the transcript", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Check the animated bubble in one browser");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await openSettledConversation(page);
  const bubble = page.locator(".ui-user-message").first();
  await bubble.scrollIntoViewIfNeeded();
  const scroller = page.locator(".conversation-scroller");
  const horizontalOverflow = () => scroller.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(await horizontalOverflow()).toBe(0);

  const selectedText = await bubble.evaluate((element) => {
    const text = element.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 12);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  const quote = page.getByRole("button", { name: "Quote selection" });
  await expect(quote).toBeVisible();
  expect(await horizontalOverflow()).toBe(0);
  await expect(quote).toBeInViewport();

  await quote.click();
  await expect(page.locator(".composer-container").getByText(selectedText, { exact: true })).toBeVisible();
  await expect(quote).toHaveCount(0);
});

test("running composer replaces stop with queue send for a follow-up draft", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "phone and tablet widths are checked once");
  // The run this test starts never settles on the mock stream, so the composer
  // stays in its running layout until explicitly stopped.
  await page.route("**/api/sessions/*/queue*", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ queue: { session_id: VISUAL_SESSION, paused: false, entries: [], updated_at: new Date().toISOString() } }) }));
  await openSettledConversation(page);
  await page.getByRole("combobox", { name: "Message", exact: true }).fill("Add the fold change for the control arm.");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  await page.getByRole("combobox", { name: "Message", exact: true }).fill("Follow up on the control arm.");
  await expect(page.getByRole("button", { name: "Stop generation" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add to the follow-up queue" })).toBeVisible();

  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => {
      const rect = (element: Element | null | undefined) => {
        if (!element) throw new Error("composer control missing while running");
        const box = element.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width };
      };
      const byLabel = (label: string) => [...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === label);
      const queueSend = byLabel("Add to the follow-up queue");
      const cluster = queueSend?.parentElement;
      const card = document.querySelector('[role="combobox"][aria-label="Message"]')?.closest(".ui-card, .ui-composer");
      if (!cluster || !card) throw new Error("composer control row missing while running");
      return {
        card: rect(card),
        queueSend: rect(queueSend),
        clusterClientWidth: cluster.clientWidth,
        clusterScrollWidth: cluster.scrollWidth,
        viewportWidth: window.innerWidth,
      };
    });
    expect(layout.clusterScrollWidth, `control row overflows the card at ${width}px`).toBeLessThanOrEqual(layout.clusterClientWidth);
    expect(layout.queueSend.left, `queue send starts inside the card at ${width}px`).toBeGreaterThanOrEqual(layout.card.left);
    expect(layout.queueSend.right, `queue send ends inside the card at ${width}px`).toBeLessThanOrEqual(layout.card.right);
    expect(layout.queueSend.right, `queue send ends inside the viewport at ${width}px`).toBeLessThanOrEqual(layout.viewportWidth);
  }
  await page.getByRole("combobox", { name: "Message", exact: true }).fill("");
  await expect(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
});

test("composer controls compact and expand as the preview divider moves at a fixed viewport", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Exercises the split pane at a fixed desktop viewport");
  const longModel = { ...FIXTURES.config.available_models[0], model: "deepseek-" + "very-long-model-name-".repeat(12) };
  await page.route("**/api/model-selection/catalog*", (route) => route.fulfill({ json: { available_models: [longModel] } }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/state*`, (route) => route.fulfill({
    json: { ...FIXTURES.sessionState, context_percent: 65, context_tokens: 41600 },
  }));
  await openSettledConversation(page);
  await page.getByRole("button", { name: /report\.md/ }).first().click();
  const divider = page.getByRole("separator", { name: "Resize preview panel" });
  const main = page.locator("#main-content");
  const card = page.locator(".composer-container");
  const approval = card.getByRole("button", { name: "Approval mode" });
  const model = card.getByRole("button", { name: "Select model and thinking level and view context" });
  const approvalLabel = approval.locator(".composer-approval-label");
  const modelLabel = model.locator(".composer-model-label");
  const effort = model.locator(".composer-model-effort");
  const cpu = model.locator(".lucide-cpu");
  const chevron = model.locator(".composer-model-chevron");
  await expect(approval).toBeEnabled();
  await expect(modelLabel).toHaveText(longModel.model);

  async function dragToWidth(width: number) {
    const box = (await divider.boundingBox())!;
    const mainBox = (await main.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(mainBox.x + 64 + width, y, { steps: 12 });
    await page.mouse.up();
  }

  await dragToWidth(650);
  await expect(approvalLabel).toBeVisible();
  await expect(effort).toBeVisible();
  await expect(cpu).toBeHidden();
  await expectControlsInsideComposer(card);

  await dragToWidth(480);
  await expect(approvalLabel).toBeHidden();
  await expect(effort).toBeHidden();
  await expect(modelLabel).toBeVisible();
  await expect(chevron).toBeVisible();
  await expectControlsInsideComposer(card);

  await dragToWidth(360);
  await expect(approvalLabel).toBeHidden();
  await expect(approval.locator(".lucide-hand")).toBeVisible();
  await expect(modelLabel).toBeHidden();
  await expect(chevron).toBeHidden();
  await expect(cpu).toBeVisible();
  await expect(model.getByRole("img").locator("circle").last()).toHaveAttribute("stroke", "var(--warn)");
  await expectControlsInsideComposer(card);
  if (process.platform === "linux") {
    await page.evaluate(() => document.fonts.ready);
    await expect(card).toHaveScreenshot("composer-compact.png");
  }

  await approval.click();
  await expect(page.getByRole("menuitem", { name: /Full access/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await model.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Context: 41.6K / 64.0K · 65%", { exact: true })).toBeVisible();
  await expect(page.getByText("Auto-compaction threshold: 70%", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await dragToWidth(650);
  await expect(approvalLabel).toBeVisible();
  await expect(modelLabel).toBeVisible();
  await expect(effort).toBeVisible();
  await expect(cpu).toBeHidden();
  expect(await page.evaluate(() => window.innerWidth)).toBe(1440);
});

test.describe("touch composer", () => {
  test.use({ hasTouch: true });

  test("Chinese compact controls open by touch and fit stop and queue-send states", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "Exercises the touch UI in a narrow viewport");
    await page.setViewportSize({ width: 320, height: 812 });
    await page.addInitScript(() => localStorage.setItem("pi-science.locale", JSON.stringify("zh-Hans")));
    await page.goto(SESSION_ROUTE);
    const card = page.locator(".composer-container");
    const approval = card.getByRole("button", { name: "审批模式" });
    const model = card.getByRole("button", { name: "选择模型、推理强度并查看上下文" });
    await approval.tap();
    await expect(page.getByRole("menuitem", { name: /请求批准/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await model.tap();
    await expect(page.getByText(/^上下文: .*19%$/)).toBeVisible();
    await expectControlsInsideComposer(card);

    const input = card.getByRole("combobox", { name: "消息", exact: true });
    await input.fill("分析对照组");
    await card.getByRole("button", { name: "发送消息" }).tap();
    await expect(card.getByRole("button", { name: "停止生成" })).toBeVisible();
    await expect(approval).toBeDisabled();
    await expect(model).toBeDisabled();
    await expectControlsInsideComposer(card);
    await input.fill("继续分析");
    await expect(card.getByRole("button", { name: "加入后续队列" })).toBeEnabled();
    await expectControlsInsideComposer(card);
  });
});

async function expectControlsInsideComposer(card: Locator) {
  const layout = await card.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const buttons = Array.from(element.querySelectorAll(".composer-toolbar button"), (button) => ({
      box: button.getBoundingClientRect(),
      label: button.getAttribute("aria-label"),
    }));
    return {
      overflow: element.scrollWidth - element.clientWidth,
      outside: buttons.filter(({ box }) => (
        box.left < bounds.left || box.right > bounds.right || box.width < 28 || box.height < 28
      )).map(({ label }) => label),
      overlapping: buttons.filter(({ box }, index) => buttons.slice(index + 1).some(({ box: other }) => (
        box.left < other.right && box.right > other.left &&
        box.top < other.bottom && box.bottom > other.top
      ))).map(({ label }) => label),
    };
  });
  expect(layout.overflow).toBeLessThanOrEqual(0);
  expect(layout.outside).toEqual([]);
  expect(layout.overlapping).toEqual([]);
}

test("mixed research resources stay compact across turns and an Inspector split", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-light", "Exercise multiple real container sizes in one session");
  const ids = Array.from({ length: 100 }, (_, i) => `10.1038/paper${i}`);
  const history = [
    ...FIXTURES.history,
    { id: "followup", role: "user", content: [{ type: "text", text: "复核数据和文献" }] },
    { id: "result", role: "assistant", content: [{ type: "text", text: [
      "## 研究结果 · Results", ids.join(" "), "See `data/a.csv` and `data/b.csv`.",
      "| Condition | Value |", "| --- | ---: |", "| Control | 0.0003 |",
      "", "```python", "x = " + "1234".repeat(90), "```",
    ].join("\n") }] },
  ];
  await page.route(`**/api/sessions/${VISUAL_SESSION}/messages?*`, route => route.fulfill({
    json: { messages: history, has_more: false, next_cursor: null, snapshot_version: "mixed" },
  }));
  await page.route(`**/api/sessions/${VISUAL_SESSION}/artifacts*`, route => route.fulfill({
    json: { turns: [...FIXTURES.artifactTurns, {
      ...FIXTURES.artifactTurns[0], turn_id: "turn-2", assistant_message_id: "result", turn_ordinal: 2,
      artifacts: Array.from({ length: 50 }, (_, i) => ({
        artifactId: `doc${i}`, path: `result-${i}.pdf`, mime: "application/pdf", size: 100, kind: "file",
      })),
    }] },
  }));
  await page.route("**/api/files/probe/**", route => route.fulfill({ json: { is_dir: false, size: 42 } }));
  await page.route("**/api/citations/snapshot*", route => route.fulfill({ json: { citations: [] } }));
  await page.goto(SESSION_ROUTE);
  const footer = page.locator(".turn-footer").filter({ hasText: "GENERATED · 50" });
  await expect(footer.getByText("REFERENCED · 2")).toBeVisible();
  await expect(footer.getByText("References (100)")).toHaveAttribute("aria-expanded", "false");
  await expect(footer.locator(".turn-preview > div")).toHaveCount(3);
  for (const width of [1280, 1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 980 });
    await expectAlignedBlocks(page);
    expect(await footer.evaluate(node => node.clientHeight)).toBeLessThanOrEqual(160);
    expect(await page.locator(".conversation-scroller").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 980 });
  const before = await footer.evaluate(node => node.clientWidth);
  await page.getByRole("button", { name: "View TSV in Inspector" }).last().click();
  await expect(page.locator('[data-variant="artifact"]').getByText("Control")).toBeVisible();
  await expect.poll(() => footer.evaluate(node => node.clientWidth)).toBeLessThan(before);
  await expectAlignedBlocks(page);
  await footer.scrollIntoViewIfNeeded();
  await expect(page.getByPlaceholder("Filter rows")).toBeVisible();
  await expect(page).toHaveScreenshot("conversation-mixed-split.png", { maxDiffPixelRatio: 0.001 });
});

test("a long model bibliography takes one row while collapsed", async ({ page }, testInfo) => {
  test.skip(!["desktop-light", "mobile"].includes(testInfo.project.name), "Check a desktop and a phone layout");
  const entries = Array.from({ length: 100 }, (_, index) => `${index + 1}. Bibliography entry ${index + 1}`);
  const history = [
    ...FIXTURES.history,
    { id: "bibliography-question", role: "user", content: [{ type: "text", text: "List the papers." }] },
    { id: "bibliography-result", role: "assistant", content: [{ type: "text", text: [
      "The bibliography follows.", "", "## Bibliography", ...entries,
    ].join("\n") }] },
  ];
  await page.route(`**/api/sessions/${VISUAL_SESSION}/messages?*`, route => route.fulfill({
    json: { messages: history, has_more: false, next_cursor: null, snapshot_version: "bibliography" },
  }));
  await page.goto(SESSION_ROUTE);
  const turn = page.locator("[data-thread-block-ids]").filter({ hasText: "The bibliography follows." });
  const references = turn.getByRole("button", { name: "References", exact: true });
  const footer = turn.locator(".turn-footer");
  await expect(references).toHaveAttribute("aria-expanded", "false");
  await expect(turn.getByText("Bibliography entry 100", { exact: true })).toHaveCount(0);
  const collapsedHeight = await footer.evaluate(node => node.clientHeight);
  expect(collapsedHeight).toBeLessThanOrEqual(48);

  await references.click();
  await expect(turn.getByText("Bibliography entry 100", { exact: true })).toBeVisible();
  expect(await footer.evaluate(node => node.clientHeight)).toBeGreaterThan(collapsedHeight);
  await references.click();
  await expect(turn.getByText("Bibliography entry 100", { exact: true })).toHaveCount(0);
  expect(await footer.evaluate(node => node.clientHeight)).toBe(collapsedHeight);
});
