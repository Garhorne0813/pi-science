import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { FeedbackProvider } from "../../components/feedback/FeedbackProvider";
import { useGuardedNavigation } from "../../app/layout/useGuardedNavigation";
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
let proposals: Array<{ id: string; expectedRevision: number; contentHash: string; status: string; candidate: typeof initial; reason: string }>;
let requests: Array<{ path: string; method: string; body: Record<string, unknown> }>;

beforeAll(async () => { await i18n.changeLanguage("en"); });
beforeEach(() => {
  record = { ...initial };
  requests = [];
  proposals = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path: url.pathname, method, body });
    let data: unknown = {};
    let status = 200;
    if (method === "GET" && url.pathname.endsWith("/records")) {
      const archived = url.searchParams.get("status") === "archived";
      const rows = archived === (record.status === "archived") ? [record] : [];
      data = { records: rows, total: rows.length, page: 1, pageSize: 20, totalPages: 1 };
    } else if (url.pathname.endsWith("/reviews")) {
      data = { records: record.status === "pending_review" ? [record] : [], proposals };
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
    } else if (method === "PATCH" && (
      body.contentHash !== (url.pathname.includes("/proposals/") ? proposals[0]?.contentHash : record.contentHash)
    )) {
      status = 409;
      data = { error: "Revision changed" };
    } else if (method === "PATCH") {
      record = { ...record, ...(body.content ?? { pinned: body.pinned }) };
      data = { record };
    } else if (method === "POST" && url.pathname.endsWith("/records")) {
      record = { ...record, ...body.content, status: "active" };
      data = { record };
    }
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function GuardHost({ children }: { children: React.ReactNode }) {
  useGuardedNavigation();
  return <>{children}</>;
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([
    { path: "/workspace/:cwd/memory", element: <GuardHost><MemoryPage /></GuardHost> },
    { path: "/workspace/:cwd/files", element: <h1>Files page</h1> },
  ], {
    initialEntries: ["/workspace/proj/memory"],
  });
  render(<QueryClientProvider client={client}>
    <FeedbackProvider>
      <RouterProvider router={router} />
    </FeedbackProvider>
  </QueryClientProvider>);
  return { client, router };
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
  // jsdom does not include the top-layer toast popover in its accessibility tree.
  const undo = (await screen.findByText("Undo")).closest("button")!;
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


it.each(["record", "proposal"])("keeps the original %s CAS while refreshing an open draft", async (kind) => {
  if (kind === "proposal") {
    record.status = "active";
    proposals = [{ id: "p1", expectedRevision: 3, contentHash: "proposal-v1", status: "pending",
      candidate: { ...record, title: "Suggested change", body: "Candidate text" }, reason: "Review" }];
  }
  const { client } = mount();
  const article = (await screen.findByRole("heading", { name: kind === "record" ? initial.title : "Suggested change" })).closest("article")!;
  fireEvent.click(within(article).getByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Body" }), { target: { value: "Original draft edit" } });
  if (kind === "record") record = { ...record, revision: 4, contentHash: "hash-4", status: "archived", body: "Concurrent update" };
  else proposals = [{ ...proposals[0]!, contentHash: "proposal-v2", candidate: { ...record, body: "Concurrent proposal edit" } }];
  await act(async () => { await client.refetchQueries({ queryKey: ["memory", "proj"] }); });
  expect(screen.getByRole("textbox", { name: "Body" })).toHaveValue("Original draft edit");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText(/This memory changed while you were editing/)).toBeVisible();
  expect(requests.find((request) => request.method === "PATCH")?.body).toMatchObject({
    expectedRevision: 3,
    contentHash: kind === "record" ? "hash-3" : "proposal-v1",
  });
  expect(screen.getByRole("textbox", { name: "Body" })).toHaveValue("Original draft edit");
});

it("distinguishes an empty collection from an empty scope filter", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const data = url.pathname.endsWith("/records")
      ? { records: [], total: 0, page: 1, pageSize: 20, totalPages: 1 }
      : url.pathname.endsWith("/reviews")
        ? { records: [], proposals: [] }
        : { projectId: "p", pendingCount: 0, enabled: true };
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  }));
  mount();
  expect(await screen.findByText("No memories yet")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "User memories" }));
  expect(await screen.findByText("No user memories yet")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "Project memories" }));
  expect(await screen.findByText("No project memories yet")).toBeVisible();

  fireEvent.change(screen.getByRole("searchbox", { name: "Search research memory" }), { target: { value: "missing" } });
  expect(await screen.findByText("No matching memories")).toBeVisible();
});

it("confirms before leaving an open memory editor", async () => {
  const { router } = mount();
  await screen.findByText(initial.body);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByRole("textbox", { name: "Body" })).toBeVisible();

  act(() => { void router.navigate("/workspace/proj/files"); });
  const firstDialog = await screen.findByRole("alertdialog");
  expect(firstDialog).toHaveTextContent("Discard unsaved memory edits?");
  fireEvent.click(within(firstDialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(router.state.location.pathname).toBe("/workspace/proj/memory");
  expect(screen.getByRole("textbox", { name: "Body" })).toBeVisible();

  act(() => { void router.navigate("/workspace/proj/files"); });
  const secondDialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(secondDialog).getByRole("button", { name: "Discard edits" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/workspace/proj/files"));
});

it("preserves a concurrent pin while saving a content-only draft", async () => {
  record = { ...initial, kind: "preference", status: "active", pinned: false };
  const { client } = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const editor = screen.getByRole("textbox", { name: "Body" });
  fireEvent.change(editor, { target: { value: "Use concise summaries" } });

  record = { ...record, pinned: true };
  await act(async () => { await client.refetchQueries({ queryKey: ["memory", "proj"] }); });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  expect(await screen.findByRole("button", { name: "Use concise summaries" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Unpin" })).toHaveAttribute("aria-pressed", "true");
  const patch = requests.find((item) => item.method === "PATCH")?.body;
  expect(patch).toMatchObject({ expectedRevision: initial.revision, contentHash: initial.contentHash });
  expect(patch?.content).not.toHaveProperty("pinned");
});
