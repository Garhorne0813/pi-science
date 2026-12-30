/** Characterization tests for the inspector's new file-edit capability:
 *  an edit button appears for editable text files, the save path calls the
 *  write API, and binary files never offer editing. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FilePreviewInspector } from "./FilePreviewInspector";
import { LIGHTWEIGHT_PREVIEW_QUERY } from "./use-lightweight-preview";
import { FeedbackContext } from "../feedback/feedback-context";
import type { FilePreviewInspector as FilePreviewInspectorT } from "../../types/thread";
import i18n from "../../i18n";
import { useUiStore } from "../../lib/ui/store";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let writeCalls: Array<{ path: string; content: string }> = [];
let writeError: Error | null = null;
let missingPath: string | null = null;
let truncatedPath: string | null = null;
let fullMarkdownLoaded = false;

const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  const method = (init.method || "GET").toUpperCase();
  if (url.includes("/api/settings/config")) return jsonResponse({ ok: true, available_models: [], model: "", thinking: "high" });
  if (method === "POST" && url.includes("/api/files/content")) {
    if (writeError) return jsonResponse({ error: writeError.message }, 500);
    const body = JSON.parse(String(init.body)) as { path: string; content: string };
    writeCalls.push({ path: body.path, content: body.content });
    return jsonResponse({ ok: true, path: body.path, size: body.content.length });
  }
  if (truncatedPath && url.includes(`/api/files/${truncatedPath}`)) {
    return fullMarkdownLoaded
      ? jsonResponse({ path: truncatedPath, encoding: "utf8", data: "# Full file\n\nComplete content", size: 29 })
      : jsonResponse({ path: truncatedPath, encoding: "utf8", data: "# Partial preview", size: 2 * 1024 * 1024, truncated: true });
  }
  if (url.includes("/api/artifacts/content/")) {
    return jsonResponse({ path: "x.txt", encoding: "utf8", data: "published version one", size: 21 });
  }
  if (missingPath && url.includes(`/api/files/${missingPath}`)) return jsonResponse({ error: "File not found" }, 404);
  if (url.includes("/api/files/unknown.bin")) return jsonResponse({ path: "unknown.bin", encoding: "base64", data: "AAE=", size: 2 });
  if (url.includes("/api/files/")) return jsonResponse({ path: "x.txt", encoding: "utf8", data: "line1\nline2\n", size: 12 });
  return jsonResponse({ error: `unhandled ${method} ${url}` }, 404);
});

function renderInspector(path: string, filename: string, kind: "text" | "pdf" = "text", content?: string) {
  const data: FilePreviewInspectorT = {
    kind: "file",
    path,
    filename,
    root: "workspace",
    artifact: undefined,
    language: kind === "text" ? "plaintext" : undefined,
    ...(content !== undefined ? { content } : {}),
  } as unknown as FilePreviewInspectorT;
  return render(
    <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
      <FilePreviewInspector data={data} onClose={() => {}} cwd="proj" />
    </FeedbackContext.Provider>,
  );
}

beforeEach(async () => {
  writeCalls = [];
  writeError = null;
  missingPath = null;
  truncatedPath = null;
  fullMarkdownLoaded = false;
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useUiStore.setState({ fileTreeReveal: null });
  window.history.replaceState({}, "", "/");
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FilePreviewInspector edit capability", () => {
  it.each(["data.csv", "data.txt"])("preserves the %s draft when preview capabilities change", async filename => {
    const media = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", (query: string) => query === LIGHTWEIGHT_PREVIEW_QUERY ? media : { matches: false });
    renderInspector(filename, filename, "text", "a,b\n1,2");
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    const draft = screen.getByRole("textbox", { name: `Edit ${filename}` });
    fireEvent.change(draft, { target: { value: "a,b\n3,4" } });
    act(() => {
      media.matches = true;
      media.dispatchEvent(new Event("change"));
    });
    expect(draft).toHaveValue("a,b\n3,4");
    expect(draft).toHaveAttribute("readonly");

    act(() => {
      media.matches = false;
      media.dispatchEvent(new Event("change"));
    });
    expect(draft).toHaveValue("a,b\n3,4");
    expect(draft).not.toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(writeCalls).toEqual([{ path: filename, content: "a,b\n3,4" }]));
  });
  it("reveals the previewed workspace file in the file tree", () => {
    renderInspector("reports/final.md", "final.md", "text", "done");
    fireEvent.click(screen.getByRole("button", { name: "More file actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reveal in file tree" }));
    expect(useUiStore.getState().fileTreeReveal).toMatchObject({ cwd: "proj", path: "reports/final.md" });
    expect(window.location.pathname).toBe("/workspace/proj/files");
  });

  it("reads a published snapshot and prevents editing or opening the live file", async () => {
    const sha256 = "a".repeat(64);
    render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <FilePreviewInspector data={{ variant: "file", path: "x.txt", filename: "x.txt", root: "workspace", sha256, version: 1 }} onClose={() => {}} cwd="proj" />
      </FeedbackContext.Provider>,
    );
    expect(await screen.findByText((_, element) => element?.tagName === "CODE" && element.textContent === "published version one")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes(`/api/artifacts/content/${sha256}?`))).toBe(true);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/files/x.txt?"))).toBe(false);
    expect(screen.getByText("Published v1")).toBeInTheDocument();
    expect(screen.queryByLabelText("Edit file")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More file actions" }));
    expect(screen.queryByRole("menuitem", { name: "Open externally" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Compare with previous version" })).toBeNull();
  });

  it("serves published image bytes by SHA", async () => {
    const sha256 = "b".repeat(64);
    render(
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter><FilePreviewInspector data={{ variant: "file", path: "plot.png", filename: "plot.png", root: "workspace", sha256 }} onClose={() => {}} cwd="proj" /></MemoryRouter>
      </FeedbackContext.Provider>,
    );
    const image = await screen.findByAltText("plot.png");
    expect(image.getAttribute("src")).toContain(`/api/artifacts/content/${sha256}/serve?`);
  });

  it("limits select-all to the code preview contents", async () => {
    renderInspector("x.txt", "x.txt", "text");

    const code = await screen.findByText((_, element) => element?.tagName === "CODE" && element.textContent === "line1\nline2\n");
    const preview = code.closest("[tabindex='0']") as HTMLElement;
    expect(preview).toBeTruthy();

    preview.focus();
    fireEvent.keyDown(preview, { key: "a", metaKey: true });

    expect(window.getSelection()?.toString()).toBe("line1\nline2\n");
  });

  it("numbers a body citation in a written document so the preview reads like the answer", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["settings", "config", "proj"], { citation_inline_style: "number" });
    const data = { kind: "file", path: "reports/draft.md", filename: "draft.md", root: "workspace", content: "该研究报告了这一结果 [10.1000/alpha](https://doi.org/10.1000/alpha)。" } as unknown as FilePreviewInspectorT;
    render(
      <QueryClientProvider client={client}>
        <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
          <FilePreviewInspector data={data} onClose={() => {}} cwd="proj" />
        </FeedbackContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findAllByText("[1]")).toHaveLength(1);
    expect(screen.queryByText("10.1000/alpha")).toBeNull();
  });

  it("limits select-all to the rendered markdown preview", async () => {
    renderInspector("readme.md", "readme.md", "text", "# Heading\n\nBody text");

    const heading = await screen.findByRole("heading", { name: "Heading" });
    const preview = heading.closest("[tabindex='0']") as HTMLElement;
    preview.focus();
    fireEvent.keyDown(preview, { key: "a", ctrlKey: true });

    const selected = window.getSelection()?.toString();
    expect(selected).toContain("Heading");
    expect(selected).toContain("Body text");
    expect(selected).not.toContain("readme.md");
  });

  it("shows an edit button for a text file and saves edits through the write API", async () => {
    renderInspector("x.txt", "x.txt", "text");

    const editButton = await screen.findByLabelText("Edit file");
    expect(editButton).toBeTruthy();

    fireEvent.click(editButton);
    const textarea = await screen.findByLabelText("Edit x.txt");
    expect((textarea as HTMLTextAreaElement).value).toContain("line1");

    fireEvent.change(textarea, { target: { value: "edited\ncontent" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(writeCalls).toHaveLength(1));
    expect(writeCalls[0]).toEqual({ path: "x.txt", content: "edited\ncontent" });
    await waitFor(() => expect(screen.getByText("Saved")).toBeTruthy());
    // After save the edit surface is gone.
    expect(screen.queryByLabelText("Edit x.txt")).toBeNull();
  });

  it("shows the failure message when the write API rejects", async () => {
    writeError = new Error("disk full");
    renderInspector("x.txt", "x.txt", "text");

    fireEvent.click(await screen.findByLabelText("Edit file"));
    const textarea = await screen.findByLabelText("Edit x.txt");
    fireEvent.change(textarea, { target: { value: "new" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.getByText(/disk full/)).toBeTruthy());
  });

  it("does not offer editing for binary formats like pdf", async () => {
    renderInspector("doc.pdf", "doc.pdf", "pdf");
    await waitFor(() => expect(screen.queryByLabelText("Edit file")).toBeNull());
  });

  it("uses the viewport scroller for both axes and renders tables flush to it", async () => {
    renderInspector("wide.csv", "wide.csv", "text", "a,b,c\n1,2,3\n4,5,6");

    const table = await screen.findByRole("table");
    const scroller = screen.getByTestId("table-preview-scroller");

    expect(scroller).toHaveClass("min-h-0", "flex-1", "overflow-auto");
    expect(scroller).toContainElement(table);
    expect(scroller.firstElementChild).not.toHaveClass("p-3", "overflow-x-auto");
    expect(table.parentElement).not.toHaveClass("p-3");
    expect(table).toHaveClass("w-max", "min-w-full");
  });

  it("shows a missing-file error for a markdown artifact reference", async () => {
    missingPath = "drafts/missing.md";
    renderInspector(missingPath, "missing.md", "text");

    await waitFor(() => expect(screen.getByText("File not found or inaccessible")).toBeInTheDocument());
  });

  it("resolves markdown image references relative to the document directory", async () => {
    renderInspector("reports/readme.md", "readme.md", "text", "![plot](./images/a.png)\n\n![wide](../shared/b.png)");

    const plot = await screen.findByRole("img", { name: "plot" });
    expect(plot.getAttribute("src")).toContain("/api/files/serve/reports/images/a.png?cwd=proj");
    const wide = screen.getByRole("img", { name: "wide" });
    expect(wide.getAttribute("src")).toContain("/api/files/serve/shared/b.png?cwd=proj");
  });

  it("caps large markdown previews and loads the full file on demand", async () => {
    truncatedPath = "large.md";
    renderInspector(truncatedPath, truncatedPath, "text");

    expect(await screen.findByText("Only the first 2 MB are shown to keep the preview responsive.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Edit file")).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("maxBytes=2097152"))).toBe(true);

    fullMarkdownLoaded = true;
    fireEvent.click(screen.getByRole("button", { name: "Load full file" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Full file" })).toBeInTheDocument());
    expect(screen.getByLabelText("Edit file")).toBeInTheDocument();
  });

  it("keeps a full Markdown read scoped to its workspace when both files share a path", async () => {
    const path = "same-path.md";
    const pending = new Map<string, (response: Response) => void>();
    const response = (title: string, truncated = false) =>
      jsonResponse({ path, encoding: "utf8", data: `# ${title}`, size: 32, truncated });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (!url.pathname.endsWith(`/files/${path}`)) return fetchMock(input, init);
      const workspace = url.searchParams.get("cwd")!;
      if (url.searchParams.has("maxBytes")) return Promise.resolve(response(`Partial ${workspace}`, true));
      return new Promise<Response>((resolve) => pending.set(workspace, resolve));
    }));
    const view = (cwd: string) => (
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <FilePreviewInspector data={{ variant: "file", path, filename: path, root: "workspace" }} onClose={() => {}} cwd={cwd} />
      </FeedbackContext.Provider>
    );
    const { rerender } = render(view("workspace-a"));
    fireEvent.click(await screen.findByRole("button", { name: "Load full file" }));
    await waitFor(() => expect(pending.has("workspace-a")).toBe(true));
    rerender(view("workspace-b"));
    await screen.findByRole("heading", { name: "Partial workspace-b" });
    fireEvent.click(screen.getByRole("button", { name: "Load full file" }));
    await waitFor(() => expect(pending.has("workspace-b")).toBe(true));

    await act(async () => pending.get("workspace-a")!(response("Stale full text")));
    expect(screen.getByRole("heading", { name: "Partial workspace-b" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Stale full text" })).toBeNull();
    await act(async () => pending.get("workspace-b")!(response("Current full text")));
    expect(await screen.findByRole("heading", { name: "Current full text" })).toBeInTheDocument();
  });

  it("cancel discards the draft", async () => {
    renderInspector("x.txt", "x.txt", "text");
    fireEvent.click(await screen.findByLabelText("Edit file"));
    const textarea = await screen.findByLabelText("Edit x.txt");
    fireEvent.change(textarea, { target: { value: "should be discarded" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(writeCalls).toHaveLength(0);
    expect(screen.queryByLabelText("Edit x.txt")).toBeNull();
  });

  it("does not apply a stale save to a different file opened in the same inspector", async () => {
    const { unmount } = renderInspector("a.txt", "a.txt", "text");
    fireEvent.click(await screen.findByLabelText("Edit file"));
    const textarea = await screen.findByLabelText("Edit a.txt");
    fireEvent.change(textarea, { target: { value: "content from a.txt" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // While the save request is in flight, open a different file in the same
    // inspector instance (the component is reused across files).
    unmount();
    renderInspector("b.txt", "b.txt", "text");
    await waitFor(() => expect(writeCalls).toHaveLength(1));
    // The stale save must not have applied b.txt's preview or offered a
    // stale draft for the next edit.
    expect(writeCalls[0]).toEqual({ path: "a.txt", content: "content from a.txt" });
    fireEvent.click(await screen.findByLabelText("Edit file"));
    const bTextarea = await screen.findByLabelText("Edit b.txt") as HTMLTextAreaElement;
    expect(bTextarea.value).toContain("line1");
    expect(bTextarea.value).not.toContain("content from a.txt");
  });
});


describe("mobile lightweight preview", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === LIGHTWEIGHT_PREVIEW_QUERY, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });

  it.each(["structure.pdb", "data.h5", "model.nc", "analysis.ipynb", "table.parquet", "sample.dos", "sample.qcode", "sample.anom", "sample.phase", "EIGENVAL", "slides.pptx"])("does not read %s and shows the desktop fallback", async (filename) => {
    renderInspector(filename, filename);
    expect(await screen.findByRole("status")).toHaveTextContent("Preview is available on desktop");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes(filename))).toBe(false);
  });

  it("offers the desktop fallback for an unrecognized binary file", async () => {
    renderInspector("unknown.bin", "unknown.bin");
    expect(await screen.findByRole("status")).toHaveTextContent("Preview is available on desktop");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders a CSV as read-only text", async () => {
    renderInspector("data.csv", "data.csv", "text", "a,b\n1,2");
    expect(await screen.findByText(/a,b/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });
});
