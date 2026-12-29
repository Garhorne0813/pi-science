// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { WorkbenchFilePicker } from "./WorkbenchFilePicker";
import { apiRequest } from "@/lib/client/api";
import i18n from "@/i18n";

vi.mock("@/lib/client/api", () => ({ apiRequest: vi.fn() }));

const rootEntries = [
  { path: "sub", name: "sub", isDir: true },
  { path: "a.pdb", name: "a.pdb", isDir: false },
  { path: "b.pdb", name: "b.pdb", isDir: false },
  { path: "c.pdb", name: "c.pdb", isDir: false },
  { path: "notes.txt", name: "notes.txt", isDir: false },
  { path: "map.mrc", name: "map.mrc", isDir: false },
];

const subEntries = [
  { path: "sub/nested", name: "nested", isDir: true },
  { path: "sub/inner.pdb", name: "inner.pdb", isDir: false },
];

const mockListing = () => {
  vi.mocked(apiRequest).mockImplementation(async (url) => {
    const u = new URL(String(url), "http://localhost");
    return (u.searchParams.get("subdir") ? subEntries : rootEntries) as never;
  });
};

beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("WorkbenchFilePicker", () => {
  it("navigates folders, breadcrumbs and parent directory, filters and toggles unsupported files", async () => {
    mockListing();
    const view = render(<WorkbenchFilePicker cwd="proj" role="source" limit={3} onSelect={() => undefined} onCancel={() => undefined} />);

    await view.findByRole("checkbox", { name: "a.pdb" });
    expect(view.queryByRole("checkbox", { name: "notes.txt" })).toBeNull();
    expect(view.queryByRole("checkbox", { name: "map.mrc" })).toBeNull();

    fireEvent.click(view.getByRole("checkbox", { name: "Show all files" }));
    expect(view.getByRole("checkbox", { name: "notes.txt" }).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(view.getByRole("checkbox", { name: "notes.txt" }));
    expect(view.queryByText("Selected 1 of 3")).toBeNull();

    fireEvent.change(view.getByRole("searchbox"), { target: { value: "b.pdb" } });
    expect(view.queryByRole("checkbox", { name: "a.pdb" })).toBeNull();
    expect(view.getByRole("checkbox", { name: "b.pdb" })).toBeTruthy();
    fireEvent.change(view.getByRole("searchbox"), { target: { value: "" } });

    fireEvent.click(view.getByRole("button", { name: "sub" }));
    await view.findByRole("checkbox", { name: "inner.pdb" });
    expect(view.getByRole("button", { name: "sub" }).getAttribute("aria-current")).toBe("page");
    expect(apiRequest).toHaveBeenCalledWith(expect.stringContaining("subdir=sub"), expect.anything());

    fireEvent.click(view.getByRole("button", { name: "Parent folder" }));
    await view.findByRole("checkbox", { name: "a.pdb" });

    fireEvent.click(view.getByRole("button", { name: "sub" }));
    await view.findByRole("checkbox", { name: "inner.pdb" });
    fireEvent.click(view.getByRole("button", { name: "Project files" }));
    await view.findByRole("checkbox", { name: "a.pdb" });
  });

  it("enforces the multi-select limit, disables unsupported rows and removes chips", async () => {
    mockListing();
    const onSelect = vi.fn();
    const view = render(<WorkbenchFilePicker cwd="proj" role="source" limit={2} onSelect={onSelect} onCancel={() => undefined} />);

    const a = await view.findByRole("checkbox", { name: "a.pdb" });
    const b = view.getByRole("checkbox", { name: "b.pdb" });
    const c = view.getByRole("checkbox", { name: "c.pdb" });

    fireEvent.click(a);
    fireEvent.click(b);
    await waitFor(() => expect(view.getByText("Selected 2 of 2")).toBeTruthy());
    expect(c.getAttribute("aria-disabled")).toBe("true");
    expect(b.getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.click(c);
    expect(view.getByText("Selected 2 of 2")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Remove a.pdb from selection" }));
    await waitFor(() => expect(view.getByText("Selected 1 of 2")).toBeTruthy());
    expect(c.getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.click(c);
    fireEvent.click(view.getByRole("button", { name: "Add selected (2)" }));
    expect(onSelect).toHaveBeenCalledWith(["b.pdb", "c.pdb"]);
  });

  it("replaces the current choice on click in single-select mode and supports cancel", async () => {
    mockListing();
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const view = render(<WorkbenchFilePicker cwd="proj" role="density" limit={1} onSelect={onSelect} onCancel={onCancel} />);

    await view.findByRole("button", { name: "map.mrc" });
    expect(view.queryByRole("button", { name: "a.pdb" })).toBeNull();
    fireEvent.click(view.getByRole("checkbox", { name: "Show all files" }));

    const a = view.getByRole("button", { name: "a.pdb" });
    const mapA = view.getByRole("button", { name: "map.mrc" });
    expect(a.getAttribute("aria-disabled")).toBe("true");
    expect(view.getByRole("button", { name: "Add selected (0)" }).getAttribute("aria-disabled")).toBe("true");

    fireEvent.click(mapA);
    await waitFor(() => expect(view.getByRole("button", { name: "Add selected (1)" })).toBeTruthy());
    expect(mapA.getAttribute("aria-current")).toBe("true");

    fireEvent.click(view.getByRole("button", { name: "Add selected (1)" }));
    expect(onSelect).toHaveBeenCalledWith(["map.mrc"]);

    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows an error state and retries a failed listing", async () => {
    let fail = true;
    vi.mocked(apiRequest).mockImplementation(async () => {
      if (fail) throw new Error("network");
      return rootEntries as never;
    });
    const view = render(<WorkbenchFilePicker cwd="proj" role="source" limit={3} onSelect={() => undefined} onCancel={() => undefined} />);

    await view.findByText("Unable to load files in this folder.");
    fail = false;
    fireEvent.click(view.getByRole("button", { name: "Retry" }));
    await view.findByRole("checkbox", { name: "a.pdb" });
  });
});
