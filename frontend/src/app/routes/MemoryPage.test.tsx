import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { FeedbackProvider } from "../../components/feedback/FeedbackProvider";
import i18n from "../../i18n";
import { MemoryPage } from "./MemoryPage";

const initial = {
  id: "r1", scope: "project", kind: "finding", title: "Result includes limitations",
  body: "Preliminary result", status: "pending_review", reviewStatus: "pending", revision: 3,
  pinned: false, contentHash: "hash-3", ownerId: "local-owner", projectId: "p",
  origin: "agent_tool", evidenceLevel: "observed", reviewRequired: true,
  createdAt: 1000, updatedAt: 2000, sources: [{ kind: "file", locator: "result.txt", projectId: "p" }],
};
let record: typeof initial;
let requests: Array<{ path: string; method: string; body: Record<string, unknown> }>;

beforeAll(async () => { await i18n.changeLanguage("en"); });
beforeEach(() => {
  record = { ...initial };
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path: url.pathname, method, body });
    let data: unknown = {};
    if (method === "GET" && url.pathname.endsWith("/records")) {
      const archived = url.searchParams.get("status") === "archived";
      const rows = archived === (record.status === "archived") ? [record] : [];
      data = { records: rows, total: rows.length, page: 1, pageSize: 20, totalPages: 1 };
    } else if (url.pathname.endsWith("/reviews")) {
      data = { records: record.status === "pending_review" ? [record] : [], proposals: [] };
    } else if (url.pathname.endsWith("/summary")) {
      data = { projectId: "p", pendingCount: 1, enabled: true };
    } else if (url.pathname.endsWith("/approve")) {
      record = { ...record, status: "active" };
      data = { record };
    } else if (url.pathname.endsWith("/archive")) {
      record = { ...record, status: "archived" };
      data = { record };
    } else if (url.pathname.endsWith("/restore")) {
      record = { ...record, status: "active" };
      data = { record };
    } else if (method === "PATCH") {
      record = { ...record, ...(body.content ?? { pinned: body.pinned }) };
      data = { record };
    } else if (method === "POST" && url.pathname.endsWith("/records")) {
      record = { ...record, ...body.content, status: "active" };
      data = { record };
    }
    return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>
    <FeedbackProvider>
      <MemoryRouter initialEntries={["/workspace/proj/memory"]}>
        <Routes><Route path="/workspace/:cwd/memory" element={<MemoryPage />} /></Routes>
      </MemoryRouter>
    </FeedbackProvider>
  </QueryClientProvider>);
}

it("adopts the complete visible candidate directly, then pins and edits it inline", async () => {
  mount();
  expect(await screen.findByText(initial.body)).toBeVisible();
  expect(await screen.findByRole("button", { name: "View current file" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Adopt" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Adopt" })).toBeNull());
  expect(requests.find((item) => item.path.endsWith("/approve"))?.body).toMatchObject({
    expectedRevision: initial.revision, contentHash: initial.contentHash,
  });
  fireEvent.click(screen.getByRole("button", { name: "Pin" }));
  expect(await screen.findByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(screen.getByRole("button", { name: initial.body })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: initial.body }));
  const editor = screen.getByRole("textbox", { name: "Body" });
  fireEvent.change(editor, { target: { value: "Updated report note" } });
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(await screen.findByRole("button", { name: "Updated report note" })).toBeVisible();
});

it("archives directly and restores from Undo", async () => {
  record.status = "active";
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
  const undo = await screen.findByRole("button", { name: "Undo" });
  expect(screen.queryByText(initial.title)).toBeNull();
  fireEvent.click(undo);
  expect(await screen.findByText(initial.title)).toBeVisible();
  expect(requests.some((request) => request.path.endsWith("/restore"))).toBe(true);
});

it("creates with just a body and uses its first line as title", async () => {
  mount();
  await screen.findByText(initial.body);
  fireEvent.click(screen.getByRole("button", { name: "New memory" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), { target: { value: "My reusable note\nMore details" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("heading", { name: "My reusable note" })).toBeVisible();
  expect(within(screen.getByRole("article")).getByRole("button", { name: /My reusable note\s+More details/ })).toBeVisible();
  expect(requests.find((request) => request.method === "POST" && request.path.endsWith("/records"))?.body)
    .toMatchObject({ content: { scope: "project", title: "My reusable note" } });
});
