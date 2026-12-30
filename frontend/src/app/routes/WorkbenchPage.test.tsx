// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchBoardPage, WorkbenchListPage } from "./WorkbenchPage";
import { apiRequest } from "@/lib/client/api";
import { useGuardedNavigation } from "@/app/layout/useGuardedNavigation";
import { clearNavigationGuards } from "@/lib/navigation-guard";

vi.mock("@/lib/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/workspace")>()),
  useRequiredWorkspaceCwd: () => "project",
}));
vi.mock("@/lib/client/api", () => ({ apiRequest: vi.fn(), ApiError: Error }));
vi.mock("@/components/inspector/TableView", () => ({ TableView: () => null }));
vi.mock("@/components/sidebar/workspace-navigation", () => ({
  useResearchReturnTarget: () => ({ to: "/workspace/project/new" }),
}));
afterEach(() => { cleanup(); clearNavigationGuards(); vi.resetAllMocks(); });
const id = "b8b69e31-44c5-4d61-9263-242121897281";
const panel = { id: "150fbd0c-6157-466c-bba2-8f44005ff0bf", viewerId: "science.table", settingsVersion: 1,
  source: { path: "a.csv", sha256: "a".repeat(64), binding: "artifact" } };
function GuardHost({ children }: { children: ReactNode }) {
  useGuardedNavigation();
  return children;
}
const routes = [
  { path: "/workspace/:cwd/workbench", element: <WorkbenchListPage /> },
  { path: "/workspace/:cwd/workbench/:boardId", element: <GuardHost><WorkbenchBoardPage /></GuardHost> },
  { path: "/workspace/:cwd/new", element: <div>conversation</div> },
];
it("offers creation from the empty list", async () => {
  vi.mocked(apiRequest).mockResolvedValue([]);
  const router = createMemoryRouter(routes, { initialEntries: ["/workspace/project/workbench"] });
  const view = render(<RouterProvider router={router} />);
  fireEvent.click(view.getByRole("link", { name: /New workbench|science.new/i }));
  await waitFor(() => expect(router.state.location.pathname.endsWith("/workbench/new")).toBe(true));
});
it("blocks navigation with a dirty full-page draft and keeps it on a failed save", async () => {
  const mocked = vi.mocked(apiRequest);
  mocked.mockImplementation(async (url, options) => {
    if (options?.method === "POST") throw new Error("network failure");
    if (url.includes(id)) return { id, revision: 1, spec: { title: "original", template: "auto", panels: [panel] } };
    return [{ id, revision: 1, title: "original" }];
  });
  const router = createMemoryRouter(routes, { initialEntries: ["/workspace/project/workbench/" + id] });
  const view = render(<RouterProvider router={router} />);
  const input = await view.findByDisplayValue("original");
  fireEvent.change(input, { target: { value: "local draft" } });
  fireEvent.click(view.getByRole("link", { name: /All workbenches|science.allWorkbenches/i }));
  await view.findByRole("alertdialog");
  fireEvent.click(view.getByRole("button", { name: /Save and leave|science.saveLeave/i }));
  await waitFor(() => expect(mocked).toHaveBeenCalledWith(expect.stringContaining("/api/workbenches?"), expect.objectContaining({ method: "POST" })));
  await waitFor(() => expect(view.getByRole("alertdialog").textContent).toMatch(/Unable to load or save|science.failed/));
  expect(view.getByDisplayValue("local draft")).toBeTruthy();
  expect(router.state.location.pathname.endsWith(id)).toBe(true);
  fireEvent.click(view.getByRole("button", { name: /Discard and leave|science.discardLeave/i }));
  await waitFor(() => expect(router.state.location.pathname.endsWith("/workbench")).toBe(true));
});
