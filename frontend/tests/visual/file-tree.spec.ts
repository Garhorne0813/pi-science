import type { Locator, Page } from "@playwright/test";
import { expect, test, workspaceRoute } from "./fixtures/app.fixture";
import { FIXED_NOW, VISUAL_CWD } from "./fixtures/data.mjs";

function folder(path: string) {
  return { path, name: path.split("/").at(-1), isDir: true, size: 0 };
}

function files(directory: string, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const name = `sample-${String(index).padStart(4, "0")}.txt`;
    return { path: `${directory}/${name}`, name, isDir: false, size: 10 };
  });
}

async function mockTree(page: Page, listings: Record<string, ReturnType<typeof folder>[]>) {
  await page.route("**/api/files?*", async (route) => {
    const path = new URL(route.request().url()).searchParams.get("subdir") ?? "";
    await route.fulfill({ json: listings[path] ?? [] });
  });
}

function row(tree: Locator, path: string) {
  return tree.locator(`[data-tree-id="${path}"] [data-tree-item]`);
}

function sticky(tree: Locator) {
  return tree.locator("[data-file-tree-sticky]");
}

async function scrollTree(scroller: Locator, top: number) {
  await scroller.evaluate((element, scrollTop) => { element.scrollTop = scrollTop; }, top);
}

for (const mode of ["page", "pane"] as const) {
  test(`sticky ancestors follow virtual scroll and actual scroller height in ${mode}`, async ({ page }, info) => {
    const darkPane = info.project.name === "desktop-dark" && mode === "pane";
    test.skip(info.project.name !== "desktop-light" && !darkPane, "exercise both entry points and the dark pane");
    const root = "project/compact";
    const branch = `${root}/branch`;
    const leaf = `${branch}/deep`;
    await mockTree(page, {
      "": [folder("project")],
      project: [folder(root)],
      [root]: [folder(branch), ...files(root, 2)],
      [branch]: [folder(leaf), ...files(branch, 2)],
      [leaf]: files(leaf, 1800),
    });
    await page.goto(workspaceRoute(VISUAL_CWD, mode === "page" ? "/files" : "/new"));
    if (mode === "pane") await page.getByRole("button", { name: "Show file tree", exact: true }).click();
    const tree = page.getByRole("tree", { name: "Drop files here to upload to the workspace root" });
    const scroller = tree.locator('[data-virtuoso-scroller="true"]');
    await row(tree, "project").click();
    await expect(row(tree, root)).toContainText("project/compact");
    await row(tree, branch).click();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await row(tree, leaf).click();
    await expect(tree.locator("[data-tree-id]").filter({ hasText: "sample-0000.txt" })).toHaveCount(1);
    await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
    await expect(sticky(tree)).toHaveCount(0);
    await scrollTree(scroller, 32 * 400);
    await expect(sticky(tree)).toHaveCount(3);
    await expect(sticky(tree).nth(0)).toHaveAttribute("data-file-tree-sticky", root);
    await expect(sticky(tree).nth(2)).toHaveAttribute("data-file-tree-sticky", leaf);
    await expect(row(tree, root)).toHaveCount(0);
    const mounted = await tree.getByRole("treeitem").count();
    info.annotations.push({ type: "virtualization", description: `${mounted} live tree rows with 1,800 files` });
    expect(mounted).toBeLessThan(75);
    await expect(sticky(tree).first().locator("xpath=../..")).toHaveAttribute("aria-hidden", "true");
    if ((mode === "page" || darkPane) && process.platform === "linux") {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      await expect(tree).toHaveScreenshot("file-tree-sticky.png");
    }

    const firstVisible = row(tree, `${leaf}/sample-0400.txt`);
    await firstVisible.focus();
    await firstVisible.press("ArrowUp");
    const focused = row(tree, `${leaf}/sample-0399.txt`);
    await expect(focused).toBeFocused();
    await expect.poll(() => focused.evaluate((element) => {
      const scroller = element.closest<HTMLElement>("[data-virtuoso-scroller]")!;
      return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    })).toBeGreaterThanOrEqual(96);
    await scrollTree(scroller, 32 * 400);

    await scroller.evaluate((element) => {
      Object.assign(element.parentElement!.style, { flex: "none", height: "100px" });
    });
    await expect(sticky(tree)).toHaveCount(1);
    await scroller.evaluate((element) => {
      element.parentElement!.style.removeProperty("height");
      element.parentElement!.style.removeProperty("flex");
    });
    await expect(sticky(tree)).toHaveCount(3);
    await scrollTree(scroller, 0);
    await expect(sticky(tree)).toHaveCount(0);
    await scrollTree(scroller, 32 * 400);
    await expect(sticky(tree)).toHaveCount(3);
    await sticky(tree).last().click();
    await expect(sticky(tree)).toHaveCount(0);
    await expect(row(tree, leaf)).toHaveAttribute("aria-expanded", "false");

    const search = tree.locator("..").getByRole("searchbox");
    await search.fill("sample");
    await expect(sticky(tree)).toHaveCount(0);
    await expect(tree.locator(".file-tree-guide")).toHaveCount(0);
  });
}

test("file tree guides and height transitions track active paths, input and motion settings", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light", "exercise fine pointer and motion settings");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mockTree(page, { "": [folder("a"), folder("b")], a: files("a", 8), b: files("b", 6) });
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
  const tree = page.getByRole("tree", { name: "Drop files here to upload to the workspace root" });
  const get = (path: string) => row(tree, path);
  await expect(get("a")).toBeVisible();
  await page.clock.install({ time: new Date(FIXED_NOW) });
  await page.clock.pauseAt(new Date(new Date(FIXED_NOW).getTime() + 1000));
  const below = () => get("b").evaluate((element) => element.getBoundingClientRect().top);
  const initial = await below();
  await get("a").dispatchEvent("click");
  await expect(tree.locator(".file-tree-motion-row")).toHaveCount(8);
  await page.clock.runFor(128);
  const expanded = await below();
  expect(expanded - initial).toBeGreaterThan(32);
  expect(expanded - initial).toBeLessThan(8 * 32);
  await get("a").dispatchEvent("click");
  await expect(tree.locator("[inert][aria-hidden='true']")).toHaveCount(8);
  expect(await below()).toBe(expanded);
  await page.clock.runFor(48);
  const collapsed = await below();
  expect(collapsed).toBeGreaterThan(initial);
  expect(collapsed).toBeLessThan(expanded);
  await get("a").dispatchEvent("click");
  await expect(tree.locator("[inert][aria-hidden='true']")).toHaveCount(0);
  expect(await below()).toBe(collapsed);
  await page.clock.runFor(48);
  expect(await below()).toBeGreaterThan(collapsed);
  await page.clock.runFor(240);
  await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
  await page.clock.resume();
  await get("b").click();
  const first = get("a/sample-0000.txt");
  await first.focus();
  await page.mouse.move(0, 0);
  const guide = (path: string) => tree.locator(`[data-tree-id="${path}"] .file-tree-guide`);
  await expect(guide("a/sample-0000.txt")).toHaveCSS("opacity", "0.45");
  await expect(guide("b/sample-0000.txt")).toHaveCSS("opacity", "0");
  await first.hover();
  await expect(guide("b/sample-0000.txt")).toHaveCSS("opacity", "0.85");

  await page.emulateMedia({ reducedMotion: "reduce" });
  await get("a").click();
  await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
  await expect(first).toHaveCount(0);
});

for (const [oldCount, newCount, delay, outcome] of [
  [8, 2, 64], [2, 8, 384], [8, 0, 384], [8, 2, 384], [8, 8, 384, "replace"],
  [8, 2, 64, "error"], [8, 2, 64, "cancel"],
] as const) {
  test(`reconciles ${oldCount} to ${newCount} files after reopening with a ${delay}ms listing${outcome ? ` (${outcome})` : ""}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-light", "exercise the height handoff in desktop Chromium");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const original = files("a", oldCount);
    const fresh = files("a", newCount);
    if (outcome === "replace") fresh[0] = { ...fresh[0]!, name: "updated.txt", path: "a/updated.txt" };
    const retainedCount = outcome === "replace" ? newCount - 1 : Math.min(oldCount, newCount);
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
    let visits = 0;
    await page.route("**/api/files?*", async (route) => {
      const path = new URL(route.request().url()).searchParams.get("subdir");
      if (path !== "a") return route.fulfill({ json: [folder("a"), folder("b")] });
      if (++visits === 1) return route.fulfill({ json: original });
      await responseGate;
      if (outcome === "error") return route.fulfill({ status: 404, json: { error: "Listing unavailable" } });
      await route.fulfill({ json: fresh });
    });
    await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
    const tree = page.getByRole("tree");
    const a = row(tree, "a");
    const below = () => row(tree, "b").evaluate((element) => element.getBoundingClientRect().top);
    const snapshots = tree.locator("[inert][aria-hidden='true']");
    await expect(a).toBeVisible();
    await page.clock.install({ time: new Date(FIXED_NOW) });
    await page.clock.pauseAt(new Date(new Date(FIXED_NOW).getTime() + 1000));
    const initial = await below();
    await a.dispatchEvent("click");
    await expect(row(tree, original[0]!.path)).toBeVisible();
    await page.clock.runFor(256);
    // Expire the cached listing without running the background polling timer.
    await page.clock.setSystemTime(new Date(new Date(FIXED_NOW).getTime() + 10_000));
    const fullHeight = await below();
    expect(fullHeight - initial).toBe(oldCount * 32);
    await a.dispatchEvent("click");
    await expect(snapshots).toHaveCount(oldCount);
    await page.clock.runFor(128);
    const collapsed = await below();
    expect(collapsed).toBeLessThan(fullHeight);
    expect(collapsed).toBeGreaterThan(initial);

    await a.dispatchEvent("click");
    await expect.poll(() => visits, { timeout: 5_000 }).toBe(2);
    expect(await below()).toBe(collapsed);
    await page.clock.runFor(delay);
    const beforeListing = await below();
    expect(beforeListing).toBeGreaterThan(collapsed);
    if (delay >= 240) expect(beforeListing).toBe(fullHeight);

    await expect(a.locator(".animate-spin")).toHaveCount(1);
    if (outcome === "cancel") {
      await a.dispatchEvent("click");
      await expect(a).toHaveAttribute("aria-expanded", "false");
    }
    const response = page.waitForResponse((result) => new URL(result.url()).searchParams.get("subdir") === "a");
    releaseResponse();
    await response;
    await expect(a.locator(".animate-spin")).toHaveCount(0);
    if (outcome === "error" || outcome === "cancel") {
      if (outcome === "error") await expect(tree.getByText("Listing unavailable")).toBeVisible();
      await page.clock.runFor(256);
      await expect(snapshots).toHaveCount(0);
      await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
      await expect(tree.getByRole("treeitem")).toHaveCount(2);
      return;
    }
    await expect(tree.getByRole("treeitem")).toHaveCount(2 + newCount);
    await expect(snapshots).toHaveCount(oldCount - retainedCount);
    const minimumRows = newCount - retainedCount;
    expect(await below()).toBeCloseTo(beforeListing + minimumRows, 0);
    if (minimumRows) {
      const firstNew = row(tree, fresh.find((entry) => !original.some((old) => old.path === entry.path))!.path);
      expect(await firstNew.evaluate((node) => node.closest("[data-file-tree-row]")!.getBoundingClientRect().height)).toBe(1);
    }
    await page.clock.runFor(256);
    await expect(snapshots).toHaveCount(0);
    await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
    expect(await below()).toBe(initial + newCount * 32);
  });
}

test("expands a child continuously while its parent is still opening", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light", "measure overlapping height transitions in Chromium");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mockTree(page, {
    "": [folder("a"), folder("z")],
    a: [folder("a/b"), { path: "a/other.txt", name: "other.txt", isDir: false, size: 1 }],
    "a/b": files("a/b", 8),
  });
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
  const tree = page.getByRole("tree");
  const a = row(tree, "a");
  const b = row(tree, "a/b");
  const below = () => row(tree, "z").evaluate((element) => element.getBoundingClientRect().top);
  await expect(a).toBeVisible();
  await page.clock.install({ time: new Date(FIXED_NOW) });
  await page.clock.pauseAt(new Date(new Date(FIXED_NOW).getTime() + 1000));

  const initial = await below();
  await a.dispatchEvent("click");
  await expect(b).toBeVisible();
  await page.clock.runFor(128);
  await expect(tree.locator(".file-tree-motion-row")).toHaveCount(2);

  const beforeChild = await below();
  await b.dispatchEvent("click");
  const firstFile = row(tree, "a/b/sample-0000.txt");
  await expect(firstFile).toBeAttached();
  const firstHeight = await firstFile.evaluate((element) =>
    element.closest("[data-file-tree-row]")!.getBoundingClientRect().height);
  expect(firstHeight).toBeLessThanOrEqual(1.5);
  let previous = await below();
  expect(previous - beforeChild).toBeCloseTo(8, 0);

  for (let frame = 0; frame < 16; frame += 1) {
    await page.clock.runFor(16);
    const top = await below();
    expect(top).toBeGreaterThanOrEqual(previous - 0.5);
    // A single frame near completion should still advance by only a fraction
    // of these eight rows, even when the parent animation finishes first.
    expect(top - previous).toBeLessThan(36);
    previous = top;
    if (frame === 7) await expect(tree.locator(".file-tree-motion-row")).toHaveCount(8);
  }

  await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
  expect(await below()).toBe(initial + 10 * 32);
});

for (const [childMotion, reopenChild, renameDuringHandoff] of [["opening", false], ["opening", false, true], ["closing", false], ["closing", true]] as const) {
  test(`collapsing a parent preserves the height of a child that is ${childMotion}${reopenChild ? " and then reopens" : renameDuringHandoff ? " while a restored file is renamed" : ""}`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop-light", "exercise nested height transitions in Chromium");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await mockTree(page, {
      "": [folder("a"), folder("z")],
      a: [folder("a/b"), { path: "a/other.txt", name: "other.txt", isDir: false, size: 1 }],
      "a/b": files("a/b", 8),
    });
    await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
    const tree = page.getByRole("tree");
    const a = row(tree, "a");
    const b = row(tree, "a/b");
    const below = () => row(tree, "z").evaluate((element) => element.getBoundingClientRect().top);
    const snapshots = tree.locator("[inert][aria-hidden='true']");
    await expect(a).toBeVisible();
    await page.clock.install({ time: new Date(FIXED_NOW) });
    await page.clock.pauseAt(new Date(new Date(FIXED_NOW).getTime() + 1000));
    const closedHeight = await below();
    await a.dispatchEvent("click");
    await expect(b).toBeVisible();
    await page.clock.runFor(256);
    const parentHeight = await below();
    await b.dispatchEvent("click");
    await expect(row(tree, "a/b/sample-0000.txt")).toBeVisible();
    if (childMotion === "closing") {
      await page.clock.runFor(256);
      await b.dispatchEvent("click");
      await expect(snapshots).toHaveCount(8);
    }
    await page.clock.runFor(64);
    let previous = await below();
    expect(previous).toBeGreaterThan(parentHeight);
    expect(previous).toBeLessThan(parentHeight + 8 * 32);

    await a.dispatchEvent("click");
    await expect(snapshots).toHaveCount(10);
    await expect(tree.getByRole("treeitem")).toHaveCount(2);
    expect(await below()).toBeCloseTo(previous, 0);
    for (let frame = 0; frame < 4; frame += 1) {
      await page.clock.runFor(16);
      const top = await below();
      expect(top).toBeLessThanOrEqual(previous + 0.5);
      expect(top).toBeGreaterThan(closedHeight);
      previous = top;
    }

    // Pause the clock across the handoff so any jump can't hide in the animation.
    const topOf = (element: Locator) => element.evaluate((node) => node.getBoundingClientRect().top);
    const childHeader = snapshots.filter({ has: page.locator('[title="a/b"]') });
    const childTop = await topOf(childHeader);
    const exitingFiles = snapshots.filter({ has: page.locator('[title^="a/b/sample-"]') });
    const expectedExitCount = childMotion === "closing" ? 8 : 0;
    await a.dispatchEvent("click");
    await expect(b).toBeVisible();
    await expect(snapshots).toHaveCount(expectedExitCount);
    expect(await topOf(b)).toBeCloseTo(childTop, 0);
    expect(await below()).toBeCloseTo(previous, 0);
    if (renameDuringHandoff) {
      const file = row(tree, "a/b/sample-0000.txt");
      await file.dispatchEvent("contextmenu", { button: 2, clientX: 400, clientY: 300 });
      await page.getByRole("menuitem", { name: "Rename", exact: true }).dispatchEvent("click");
      const editor = tree.getByRole("textbox", { name: "Rename" });
      await expect(editor).toBeFocused();
      await editor.fill("renamed.txt");
      await expect(tree.locator('[title="a/b/sample-0000.txt"]')).toHaveCount(0);
      const inputNode = await editor.elementHandle();
      await page.clock.runFor(256);
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue("renamed.txt");
      expect(await inputNode!.evaluate((node) => node.isConnected)).toBe(true);
      await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
      await editor.press("Escape");
      await expect(file).toBeVisible();
      return;
    }
    if (childMotion === "closing" && !reopenChild) {
      // An unrelated toggle recomputes the rows while the old children of b
      // are still exiting. The clock stays paused across both projections.
      const exitPositions = () => exitingFiles.evaluateAll((nodes) =>
        nodes.map((node) => ({ text: node.textContent, top: node.getBoundingClientRect().top })));
      const beforeToggle = await exitPositions();
      const z = row(tree, "z");
      await z.dispatchEvent("click");
      await expect(z).toHaveAttribute("aria-expanded", "true");
      await expect(z.locator(".animate-spin")).toHaveCount(0);
      expect(await topOf(b)).toBeCloseTo(childTop, 0);
      expect(await below()).toBeCloseTo(previous, 0);
      expect(await exitPositions()).toEqual(beforeToggle);
    }
    const reopenFrame = 4;
    for (let frame = 0; frame < (reopenChild ? 16 + reopenFrame : 16); frame += 1) {
      const childHasReopened = reopenChild && frame >= reopenFrame;
      if (childMotion === "closing" && !childHasReopened && frame < 15) {
        await expect(exitingFiles).toHaveCount(8);
        const fileTops = await exitingFiles.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
        const headerBottom = await b.evaluate((node) => node.closest("[data-file-tree-row]")!.getBoundingClientRect().bottom);
        expect(Math.min(...fileTops)).toBeGreaterThanOrEqual(headerBottom - 0.5);
        expect(await topOf(b)).toBeCloseTo(childTop, 0);
      }
      if (reopenChild && frame === reopenFrame) {
        previous = await below();
        const firstExit = exitingFiles.first();
        const exitHeight = await firstExit.evaluate((node) => node.getBoundingClientRect().height);
        expect(exitHeight).toBeGreaterThan(2);
        await b.dispatchEvent("click");
        const firstFile = row(tree, "a/b/sample-0000.txt");
        await expect(firstFile).toBeVisible();
        await expect(exitingFiles).toHaveCount(0);
        await expect(tree.getByRole("treeitem")).toHaveCount(12);
        expect(await below()).toBeCloseTo(previous, 0);
        const liveHeight = await firstFile.evaluate((node) => node.closest("[data-file-tree-row]")!.getBoundingClientRect().height);
        expect(liveHeight).toBeCloseTo(exitHeight, 0);
      }
      await page.clock.runFor(16);
      if (childMotion === "opening" || childHasReopened) {
        const top = await below();
        expect(top).toBeGreaterThanOrEqual(previous - 0.5);
        previous = top;
      }
    }

    const childOpen = childMotion === "opening" || reopenChild;
    await expect(snapshots).toHaveCount(0);
    await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
    expect(await below()).toBe(parentHeight + (childOpen ? 8 * 32 : 0));
    await expect(b).toHaveAttribute("aria-expanded", String(childOpen));

    await a.dispatchEvent("click");
    await expect(snapshots).toHaveCount(childOpen ? 10 : 2);
    await page.clock.runFor(256);
    await expect(snapshots).toHaveCount(0);
    expect(await below()).toBe(closedHeight);
  });
}

test("collapsing an offscreen sticky folder restores keyboard focus with a long sibling", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light", "exercise focus recovery in a real virtual tree");
  await mockTree(page, {
    "": [folder("a"), folder("b")],
    a: [folder("a/compact")],
    "a/compact": files("a/compact", 1500),
    b: files("b", 1500),
  });
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
  const tree = page.getByRole("tree");
  const scroller = tree.locator('[data-virtuoso-scroller="true"]');
  const b = row(tree, "b");
  await b.click();
  await expect(row(tree, "b/sample-0000.txt")).toBeVisible();
  await row(tree, "a").click();
  await expect(row(tree, "a/compact/sample-0000.txt")).toBeVisible();

  await scrollTree(scroller, 32 * 400);
  const stickyA = sticky(tree).filter({ hasText: "a/compact" });
  await expect(stickyA).toBeVisible();
  await expect(row(tree, "a/compact")).toHaveCount(0);
  const deepFile = row(tree, "a/compact/sample-0402.txt");
  await deepFile.focus();
  await expect(deepFile).toBeFocused();
  await stickyA.click();

  const collapsed = row(tree, "a");
  await expect(collapsed).toHaveAttribute("aria-expanded", "false");
  await expect(collapsed).toBeFocused();
  await collapsed.press("ArrowDown");
  await expect(b).toBeFocused();

  // Pointer operation of the sticky overlay must also preserve focus outside the tree.
  await collapsed.click();
  await expect(row(tree, "a/compact/sample-0000.txt")).toBeVisible();
  await scrollTree(scroller, 32 * 400);
  await expect(stickyA).toBeVisible();
  const search = page.getByRole("searchbox");
  await search.focus();
  await stickyA.click();
  await expect(stickyA).toHaveCount(0);
  await expect(search).toBeFocused();
});

test("keeps an outer sticky folder during a child exit and uploads to its compact path", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light", "exercise desktop file drop and sticky geometry");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const parent = "a/compact";
  const child = `${parent}/b`;
  await mockTree(page, {
    "": [folder("a")],
    a: [folder(parent)],
    [parent]: [folder(child), ...files(parent, 60)],
    [child]: files(child, 8),
  });
  await page.route("**/api/files/upload?*", (route) => route.fulfill({ json: { ok: true } }));
  await page.goto(workspaceRoute(VISUAL_CWD, "/files"));
  const tree = page.getByRole("tree");
  const scroller = tree.locator('[data-virtuoso-scroller="true"]');
  const stickyParent = tree.locator(`[data-file-tree-sticky="${parent}"]`);
  const stickyChild = tree.locator(`[data-file-tree-sticky="${child}"]`);
  await expect(row(tree, "a")).toBeVisible();
  await page.clock.install({ time: new Date(FIXED_NOW) });
  await page.clock.pauseAt(new Date(new Date(FIXED_NOW).getTime() + 1000));
  await row(tree, "a").dispatchEvent("click");
  await expect(row(tree, child)).toBeVisible();
  await page.clock.runFor(256);
  await row(tree, child).dispatchEvent("click");
  await expect(row(tree, `${child}/sample-0000.txt`)).toBeVisible();
  await page.clock.runFor(256);

  await scrollTree(scroller, 32 * 4);
  await page.clock.runFor(16);
  await expect(stickyChild).toBeVisible();
  const search = page.getByRole("searchbox");
  await search.focus();
  await stickyChild.dispatchEvent("click");
  await expect(tree.locator("[inert]")).toHaveCount(8);
  await page.clock.runFor(32);
  await expect(stickyParent).toBeVisible();
  await expect(stickyChild).toHaveCount(0);
  await expect(search).toBeFocused();
  await page.clock.runFor(240);
  await expect(tree.locator("[inert]")).toHaveCount(0);
  await expect(stickyParent).toBeVisible();

  const data = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["sample"], "sample-upload.txt", { type: "text/plain" }));
    return transfer;
  });
  const label = stickyParent.getByText("a/compact");
  await label.dispatchEvent("dragover", { dataTransfer: data });
  await expect(stickyParent).toHaveAttribute("data-drop-state", "valid");
  const upload = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/files/upload");
  await label.dispatchEvent("drop", { dataTransfer: data });
  expect(new URL((await upload).url()).searchParams.get("path")).toBe(`${parent}/sample-upload.txt`);
});

test.describe("touch file tree", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const theme of ["light", "dark"]) {
    test(`reserves touch row space and clears hover guides in ${theme} mode`, async ({ page }, info) => {
      test.skip(info.project.name !== "mobile", "exercise the coarse pointer layout");
      await page.addInitScript((value) => {
        window.localStorage.setItem("pi-science.theme", JSON.stringify(value));
      }, theme);
      await mockTree(page, {
        "": [folder("p")],
        p: [folder("p/q"), ...files("p", 1)],
        "p/q": [folder("p/q/r"), ...files("p/q", 1)],
        "p/q/r": files("p/q/r", 80),
      });
      await page.goto(workspaceRoute(VISUAL_CWD, "/new"));
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.getByRole("button", { name: "Show file tree", exact: true }).tap();
      const tree = page.getByRole("tree", { name: "Drop files here to upload to the workspace root" });
      for (const path of ["p", "p/q", "p/q/r"]) {
        await row(tree, path).tap();
        await expect(row(tree, path)).toHaveAttribute("aria-expanded", "true");
      }
      const scroller = tree.locator('[data-virtuoso-scroller="true"]');
      // The last tap starts an asynchronous directory fetch and projection.
      // Scrolling before the virtual list has enough rows silently clamps to 0.
      await expect(row(tree, "p/q/r/sample-0000.txt")).toBeVisible();
      await expect(tree.locator(".file-tree-motion-row")).toHaveCount(0);
      const top = 44 * 30;
      await expect.poll(() => scroller.evaluate((element) =>
        element.scrollHeight - element.clientHeight,
      )).toBeGreaterThanOrEqual(top);
      await scrollTree(scroller, top);
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(top);
      await expect(sticky(tree)).toHaveCount(2);
      await expect(sticky(tree).last()).toHaveAttribute("data-file-tree-sticky", "p/q");
      await expect(tree.locator(".file-tree-scroll")).not.toHaveAttribute("data-mouse-hover");
      await sticky(tree).last().tap();
      await expect(row(tree, "p/q")).toHaveAttribute("aria-expanded", "false");
    });
  }
});
