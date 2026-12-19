import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { HostGrantsTab } from "./HostGrantsTab";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("adds, changes and removes a folder grant for the open workspace", async () => {
  await i18n.changeLanguage("en");
  const cwd = "/workspaces/project";
  const path = "/research/data";
  const configured = [{ path: "/research/reference", mode: "ro" }];
  const workspaceKey = "workspace-key";
  let revision = 0;
  let grants: typeof configured = [];
  const mutations: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const input = JSON.parse(String(init.body));
        mutations.push(input);
        revision++;
        grants = input.mode ? [{ path: input.path, mode: input.mode }] : [];
      }
      return Response.json({ workspaceKey, revision, grants, configured });
    }),
  );
  render(<HostGrantsTab cwd={cwd} />);
  expect(await screen.findByText("/research/reference")).toBeVisible();
  expect(screen.queryByLabelText("Remove access /research/reference")).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Folder path on the server"), { target: { value: path } });
  fireEvent.click(screen.getByRole("button", { name: "Save access" }));
  const access = await screen.findByRole("combobox", { name: `Access ${path}` });
  fireEvent.change(access, { target: { value: "rw" } });
  await waitFor(() => expect(access).toHaveValue("rw"));
  fireEvent.click(screen.getByRole("button", { name: `Remove access ${path}` }));
  await screen.findByText("No workspace folders have been added.");
  expect(mutations).toEqual([
    { cwd, path, mode: "ro", workspaceKey, revision: 0 },
    { cwd, path, mode: "rw", workspaceKey, revision: 1 },
    { cwd, path, mode: null, workspaceKey, revision: 2 },
  ]);
});
