import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "./browser-executable.mjs";


const frontend = process.env.PI_SCIENCE_FRONTEND_URL || "http://127.0.0.1:5173";
const backend = process.env.PI_SCIENCE_BACKEND_URL || "http://127.0.0.1:8787";
const chromePath = await resolveBrowserExecutable();
const workspace = path.join(os.tmpdir(), `pi-science-notebook-uat-${process.pid}`);
const screenshot = path.join(os.tmpdir(), "pi-science-notebook-uat.png");
const internalToken = process.env.PI_SCIENCE_INTERNAL_TOKEN;

function authenticatedInit(init = {}) {
  const headers = new Headers(init.headers);
  if (internalToken) headers.set("x-pi-science-internal-token", internalToken);
  return { ...init, headers };
}


async function api(endpoint, init) {
  const response = await fetch(`${backend}${endpoint}`, authenticatedInit(init));
  if (!response.ok) throw new Error(`${endpoint}: ${response.status} ${await response.text()}`);
  return response.json();
}


async function seedWorkspace() {
  await mkdir(path.join(workspace, ".pi-science"), { recursive: true });
  await writeFile(path.join(workspace, "analysis.ipynb"), JSON.stringify({
    cells: [
      { cell_type: "markdown", metadata: {}, source: ["# Notebook UI UAT"] },
      {
        cell_type: "code",
        execution_count: 1,
        metadata: {},
        outputs: [{ output_type: "stream", name: "stdout", text: ["stored output\\n"] }],
        source: ["x = 40"],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: ["x + 2"],
      },
    ],
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" },
    },
    nbformat: 4,
    nbformat_minor: 5,
  }, null, 2));
}


async function waitForNotebookKernel(cwd) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = await api("/api/kernels/status");
    const kernel = status.sessions.find((item) => item.cwd === cwd && item.notebookId?.startsWith("file-"));
    if (kernel) return kernel;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No file notebook kernel started in ${cwd}`);
}


async function run() {
  await seedWorkspace();
  const cwd = await realpath(workspace);
  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
  const runtimeErrors = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(message.text());
  });
  try {
    const route = `/workspace/${encodeURIComponent(cwd)}/files?type=notebook`;
    await page.goto(`${frontend}${route}`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Files", exact: true }).waitFor();
    await page.getByRole("button", { name: /analysis\.ipynb/ }).click();
    await page.getByText("Notebook UI UAT").waitFor();
    await page.getByText("stored output").waitFor();

    await page.getByRole("button", { name: "Run code cell 2" }).click();
    await page.getByRole("button", { name: "Run code cell 2" }).getByText("Run", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Run code cell 3" }).click();
    await page.locator('[data-variant="notebook-file"]').getByText("42", { exact: true }).waitFor();
    const session = await waitForNotebookKernel(cwd);
    await page.screenshot({ path: screenshot, fullPage: true });

    await page.getByRole("button", { name: "Close analysis.ipynb" }).click();
    const confirmation = page.getByRole("dialog", { name: "Unsaved changes" });
    await confirmation.getByRole("button", { name: "Discard changes" }).click();
    await page.getByRole("tab", { name: "analysis.ipynb" }).waitFor({ state: "detached" });
    const status = await api("/api/kernels/status");
    if (!status.sessions.some((item) => item.cwd === cwd && item.notebookId === session.notebookId && item.alive)) {
      throw new Error("Closing the preview tab stopped its notebook kernel");
    }
    if (runtimeErrors.length) throw new Error(`Browser runtime errors:\n${runtimeErrors.join("\n")}`);

    console.log("PASS notebook markdown and stored output rendered");
    console.log("PASS sequential cells shared a workspace-scoped kernel and returned 42");
    console.log("PASS closing the preview tab preserved the notebook kernel");
    console.log(`SCREENSHOT ${screenshot}`);
  } finally {
    await browser.close();
    const status = await api("/api/kernels/status").catch(() => null);
    const kernels = status?.sessions.filter((item) => item.cwd === cwd && item.notebookId?.startsWith("file-")) ?? [];
    for (const kernel of kernels) {
      await api(`/api/kernels/${encodeURIComponent(kernel.notebookId)}/shutdown?cwd=${encodeURIComponent(cwd)}`, { method: "POST" }).catch(() => undefined);
    }
    await rm(workspace, { recursive: true, force: true });
  }
}


run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
