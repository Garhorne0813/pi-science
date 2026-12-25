import { createHash } from "node:crypto";
import { test, expect, waitForConversationSettled, workspaceRoute } from "./fixtures/app.fixture";
import { VISUAL_CWD } from "./fixtures/data.mjs";
import { previewFiles } from "./fixtures/preview-files";

test("SeqLoom worker, linked table and Mol* survive layout changes", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  // Align the legacy fixture's ATOM fields to PDB columns 13–16 and 22.
  const pdb = String(previewFiles["sample.pdb"]!.data)
    .replace(/^(ATOM.{7})/gm, "$1 ")
    .split("\n")
    .map((line) =>
      line.startsWith("ATOM") && line.slice(22, 26).trim() === "1"
        ? line.slice(0, 26) + "B" + line.slice(27)
        : line,
    )
    .join("\n");
  // Synthetic 8³ CCP4 volume with a high-density interior and a zero border.
  const volume = Buffer.alloc(1024 + 8 ** 3 * 4);
  [8, 8, 8, 2, 0, 0, 0, 8, 8, 8].forEach((v, i) => volume.writeInt32LE(v, i * 4));
  [20, 20, 20, 90, 90, 90].forEach((v, i) => volume.writeFloatLE(v, 40 + i * 4));
  [1, 2, 3].forEach((v, i) => volume.writeInt32LE(v, 64 + i * 4));
  volume.writeFloatLE(1, 80);
  volume.writeInt32LE(1, 88);
  volume.write("MAP DA", 208);
  for (let x = 3; x <= 4; x++)
    for (let y = 3; y <= 4; y++)
      for (let z = 3; z <= 4; z++) volume.writeFloatLE(1, 1024 + 4 * (x + 8 * y + 64 * z));
  const files: Record<string, string> = {
    "demo.a3m": ">ref\nKk-V\n>other\nKA-\n",
    "positions.csv":
      "pos,label\n1,first\n2,insertion\n3,missing\nbad,invalid-row\n" +
      Array.from({ length: 18 }, (_, i) => "1,variant-" + i + "\n").join(""),
    "sample.pdb": pdb,
    "mapping.json": JSON.stringify({
      schemaVersion: 1,
      anchorSpace: "bio.seq.ref@1",
      adapterId: "bio.pdb-to-ref@1",
      anchorSha256: hash("KKV"),
      sourceSha256: hash(pdb),
      entries: [{ ref: 1, local: { chain: "A", authSeq: 1, insCode: "B" } }],
    }),
  };
  let finishSave!: () => void;
  const gate = new Promise<void>((resolve) => {
    finishSave = resolve;
  });
  await page.route("**/api/workbenches**", async (route) => {
    if (route.request().method() === "POST") {
      await gate;
      return route.fulfill({ status: 409, json: { error: "input_changed" } });
    }
    return route.fulfill({ json: [] });
  });
  await page.route("**/api/files**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files" && !url.searchParams.get("subdir")) {
      const response = await route.fetch();
      return route.fulfill({
        response,
        json: [
          ...(await response.json()),
          { path: "demo.a3m", name: "demo.a3m", isDir: false, size: 20, modified: 1755268800000 },
        ],
      });
    }
    if (url.pathname === "/api/files/serve/demo.mrc")
      return route.fulfill({ body: volume, contentType: "application/octet-stream" });
    const data = files[url.pathname.replace("/api/files/serve/", "")];
    if (data) return route.fulfill({ body: data, headers: { ETag: hash(data) } });
    await route.continue();
  });
  await page.goto(workspaceRoute(VISUAL_CWD));
  await waitForConversationSettled(page);
  await page
    .locator("#workspace-context-panel")
    .getByRole("button", { name: "Show file tree", exact: true })
    .click();
  await page
    .getByRole("region", { name: "Workspace file tree" })
    .getByRole("button", { name: "demo.a3m" })
    .click();
  await expect(page.locator(".sl-ruler canvas").first()).toBeVisible();
  await page.getByRole("button", { name: "Add to workbench" }).click();
  await page.getByRole("button", { name: "Preview layout", exact: true }).click();
  await page.getByRole("menuitem", { name: "Focus file", exact: true }).click();
  const board = page.locator('[data-variant="workbench"]');
  await expect(board.getByRole("heading", { level: 1 })).toHaveText("Workbench");
  const toolbarMetrics = await board
    .locator("fieldset")
    .filter({ hasText: "Save & pin" })
    .first()
    .evaluate((el) => ({
      height: Math.round(el.getBoundingClientRect().height),
      overflow: el.scrollWidth > el.clientWidth + 1,
    }));
  expect(toolbarMetrics.height).toBeLessThanOrEqual(32);
  expect(toolbarMetrics.overflow).toBe(false);
  await expect(board.getByRole("button", { name: "Save & pin" })).toHaveAttribute(
    "data-astryx-pressable",
    "",
  );
  const settings = board.getByRole("button", { name: "Settings", exact: true });
  const input = board.getByPlaceholder("Project file path");
  await settings.click();
  await expect(input).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(input).not.toBeVisible();
  await settings.click();
  await expect(input).toBeVisible();
  for (const file of ["sample.pdb", "positions.csv"]) {
    await input.fill(file);
    await input.press("Enter");
  }
  const density = board.getByPlaceholder(/density map path/);
  await density.fill("demo.mrc");
  const volumeRead = page.waitForRequest(
    (req) => req.url().includes("demo.mrc") && !req.headers().range,
  );
  await density.press("Enter");
  await volumeRead;
  const map = board.getByPlaceholder(/mapping JSON/);
  await map.fill("mapping.json");
  await map.press("Enter");
  const col = board.getByPlaceholder(/position column/);
  await col.fill("pos");
  await col.press("Enter");
  await expect(board.getByText("Unverified", { exact: true })).toBeVisible();
  const anchor = board.getByPlaceholder("Reference sequence SHA-256");
  await anchor.fill(hash("other"));
  await anchor.press("Enter");
  await expect(board.getByText("Stale", { exact: true })).toHaveCount(3);
  await anchor.fill(hash("KKV"));
  await anchor.press("Enter");
  await expect(board.getByText(/\d+ atoms/)).toBeVisible();
  await expect(board.getByRole("button", { name: "Single chain", exact: true })).toBeVisible();
  await expect(board.getByRole("button", { name: "Multi-chain", exact: true })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(board.getByText("Needs at least 2 mapped chains")).toBeVisible();
  await board.locator('dialog').getByRole("button", { name: "Close", exact: true }).click();
  await expect.poll(() => page.workers().length).toBeGreaterThanOrEqual(2);
  const canvas = await board.locator(".msp-plugin canvas").first().elementHandle();
  await board.getByRole("button", { name: "Layout: Auto", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Main top", exact: true }).click();
  expect(await canvas!.evaluate((e) => e.isConnected)).toBe(true);
  const first = board.getByRole("button", { name: /first/ });
  await first.click();
  await expect(board.getByRole("button", { name: /variant-0/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(board.getByText("Linked", { exact: true })).toHaveCount(3, { timeout: 5000 });
  await board.getByRole("button", { name: /insertion/ }).click();
  await expect(board.getByText("Unmapped", { exact: true })).toHaveCount(2);
  await board
    .locator(".sl-ruler canvas")
    .first()
    .click({ position: { x: 8, y: 8 } });
  await expect(first).toHaveAttribute("aria-pressed", "true", { timeout: 4000 });
  await board.getByRole("button", { name: /insertion/ }).click();
  await board.locator('[data-seqid="0"]').first().click();
  await expect(first).toHaveAttribute("aria-pressed", "true", { timeout: 4000 });
  await board.locator('[data-seqid="1"]').first().click();
  await expect(first).toHaveAttribute("aria-pressed", "false");
  await expect(board.getByText("Linked", { exact: true })).toHaveCount(0);
  await expect(board.getByText("Unmapped", { exact: true })).toHaveCount(1);
  await first.click();
  const invalid = board.getByRole("button", { name: /invalid-row/ });
  await invalid.click();
  await expect(invalid).toHaveAttribute("aria-pressed", "true");
  await expect(board.getByText("Linked", { exact: true })).toHaveCount(0);
  await first.click();
  // The second displayed column is a gap in the reference.
  await board
    .locator(".sl-ruler canvas")
    .first()
    .click({ position: { x: 22, y: 8 } });
  await expect(first).toHaveAttribute("aria-pressed", "false");
  await expect(board.getByText("Unmapped", { exact: true })).toHaveCount(1);
  await expect(board.getByText("Linked", { exact: true })).toHaveCount(0);
  // Measure the event-to-next-frame path only after the three adapters are ready.
  const timings = await board.evaluate(async (root) => {
    const row = (text: string) =>
      Array.from(root.querySelectorAll("button")).find((button) =>
        button.textContent?.includes(text),
      )!;
    const first = row("first"),
      insertion = row("insertion");
    const samples: number[] = [];
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    for (let i = 0; i < 20; i++) {
      insertion.click();
      await frame();
      const start = performance.now();
      first.click();
      await frame();
      if (
        Array.from(root.querySelectorAll('[role="status"]')).filter(
          (el) => el.textContent === "Linked",
        ).length !== 3
      )
        throw Error("Selection did not reach all panels");
      samples.push(performance.now() - start);
    }
    return samples.sort((a, b) => a - b);
  });
  console.log("Table to MSA and structure, next frame P95 (ms)", timings[18]);
  const dividers = board.getByRole("separator", { name: "", exact: true });
  await expect(dividers).toHaveCount(2);
  const post = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().includes("/api/workbenches"),
  );
  await board.getByRole("button", { name: "Save & pin" }).click();
  const payload = (await post).postDataJSON();
  expect(Object.values(payload.observed)).toEqual(
    expect.arrayContaining([
      { source: hash(files["demo.a3m"]!) },
      { source: hash(files["positions.csv"]!) },
      {
        source: hash(pdb),
        density: createHash("sha256").update(volume).digest("hex"),
        mapping: hash(files["mapping.json"]!),
      },
    ]),
  );
  expect(
    payload.spec.panels.find((p: { viewerId: string }) => p.viewerId === "science.table")
      .tableSha256,
  ).toBe(hash(files["positions.csv"]!));
  await expect(dividers).toHaveCount(0);
  finishSave();
  await expect(board.getByText(/File changed/)).toBeVisible();
  await expect(dividers).toHaveCount(2);
  files["positions.csv"] = "pos,label\n1,replaced\n";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await board.getByRole("button", { name: /Stale.*Reload/ }).click();
  await settings.click();
  await expect(anchor).toHaveValue("");
  await expect(board.getByText("Unverified", { exact: true })).toBeVisible();
  await board.locator('dialog').getByRole("button", { name: "Close", exact: true }).click();
  await board.getByRole("button", { name: /replaced/ }).click();
  await expect(board.getByText("Linked", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect(await canvas!.evaluate((e) => e.isConnected)).toBe(true);
  // Open five more structures. The original remains in the flat pool, and
  // activating a suspended view must yield another lease.
  await settings.click();
  for (let i = 0; i < 5; i++) {
    await input.fill("sample.pdb");
    await input.press("Enter");
    await expect(
      board
        .locator("section")
        .last()
        .getByText(/\d+ atoms/),
    ).toBeVisible();
  }
  await board.locator('dialog').getByRole("button", { name: "Close", exact: true }).click();
  await expect(board.locator(".msp-plugin")).toHaveCount(3);
  const paused = board.locator("section").filter({ hasText: "Resume interaction" });
  await expect(paused).toHaveCount(3);
  await board.getByRole("button", { name: "sample.pdb", exact: true }).first().click();
  await expect(board.getByText(/\d+ atoms/).filter({ visible: true })).toBeVisible();
  await expect(board.locator(".msp-plugin")).toHaveCount(3);
});

test("full-page workbench creation and save-and-leave protect drafts", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop-light");
  const path = "workbench-review.csv";
  const contents = "pos,label\n1,example\n";
  const hash = createHash("sha256").update(contents).digest("hex");
  let saved: { id: string; revision: number; spec: { title: string; panels: Array<{ id: string; source: { path: string; binding: string; sha256?: string } }> } } | undefined;
  await page.route("**/api/workbenches**", async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      const panels = body.spec.panels.map((panel: { id: string; source: { path: string } }) => ({
        ...panel, source: { path: panel.source.path, binding: "snapshot", sha256: hash },
      }));
      saved = { id: body.id, revision: body.expected_revision + 1, spec: { ...body.spec, panels } };
      return route.fulfill({ json: saved });
    }
    if (url.pathname.includes("/content/")) return route.fulfill({ body: contents, headers: { ETag: hash } });
    if (url.pathname === "/api/workbenches") return route.fulfill({
      json: saved ? [{ id: saved.id, revision: saved.revision, title: saved.spec.title }] : [],
    });
    return saved ? route.fulfill({ json: saved }) : route.fulfill({ status: 404 });
  });
  await page.route("**/api/files**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/files/serve/" + path) return route.fulfill({ body: contents, headers: { ETag: hash } });
    if (url.pathname === "/api/files") return route.fulfill({
      json: [{ path, name: path, isDir: false, size: contents.length, modified: 1755268800000 }],
    });
    await route.continue();
  });
  const list = workspaceRoute(VISUAL_CWD, "/workbench");
  await page.goto(list);
  await page.getByRole("link", { name: "New workbench", exact: true }).click();
  const board = page.locator('[data-variant="workbench"]');
  await board.getByRole("button", { name: "Choose project files", exact: true }).click();
  await page.getByRole("checkbox", { name: path }).check();
  await page.getByRole("button", { name: "Add selected (1)" }).click();
  await page.locator("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(board.getByText("example", { exact: true })).toBeVisible();
  await board.getByRole("button", { name: "Save & pin", exact: true }).click();
  await expect.poll(() => Boolean(saved && page.url().endsWith(saved.id))).toBe(true);
  await expect(board.getByRole("heading", { level: 1 })).toHaveText("Workbench");
  await board.getByRole("textbox", { name: "Workbench", exact: true }).fill("updated title");
  await page.getByRole("link", { name: "All workbenches", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.getByRole("button", { name: "Continue editing", exact: true }).click();
  await expect(board.getByRole("textbox", { name: "Workbench", exact: true })).toHaveValue("updated title");
  await page.getByRole("link", { name: "All workbenches", exact: true }).click();
  await page.getByRole("button", { name: "Save and leave", exact: true }).click();
  await expect(page.getByRole("link", { name: /updated title/ })).toBeVisible();
  expect(saved?.revision).toBe(2);
});
