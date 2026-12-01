import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { settingsSchema } from "@pi-science/contracts";
import { MemoryTab } from "./MemoryTab";
import { SettingsContent } from "./SettingsContent";
import { SettingsDraftProvider } from "./settings-draft";
import { useUiStore } from "../../lib/ui";
import i18n from "../../i18n";
let calls: Array<{ url: string; method: string; body: any }>;
let conflict: boolean;
let memoryEnabled: boolean;
beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  calls = [];
  conflict = false;
  memoryEnabled = true;
  let savedSettings: ReturnType<typeof settingsSchema.parse> | undefined;
  let revision = 4;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input),
        method = init.method ?? "GET",
        body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });
      const status = method === "PATCH" && conflict ? 409 : 200;
      if (method === "PATCH" && status === 200) {
        savedSettings = settingsSchema.parse(body.settings);
        revision++;
      }
      return new Response(
        JSON.stringify(
          status === 409
            ? { error: "Settings revision changed" }
            : url.includes("/model-selection/catalog")
              ? {
                  available_models: [
                    { id: "configured/model", label: "Configured model" },
                  ],
                }
              : {
                  ...(savedSettings ?? settingsSchema.parse({ enabled: memoryEnabled })),
                  revision,
                },
        ),
        { status, headers: { "content-type": "application/json" } },
      );
    }),
  );
});
afterEach(() => { sessionStorage.clear();
  cleanup();
  vi.unstubAllGlobals();
});
function mount(ui = <MemoryTab />) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}
it("edits global Memory policy with CAS, without requiring cwd or permitting science-review bypass", async () => {
  mount();
  const review = await screen.findByRole("button", {
    name: "Review mode: Smart review (recommended)",
  });
  fireEvent.pointerDown(review);
  fireEvent.click(review);
  fireEvent.click(
    await screen.findByRole("menuitemradio", {
      name: "Review everything manually",
    }),
  );
  await screen.findByRole("status");
  await waitFor(() =>
    expect(calls.some((c) => c.method === "PATCH")).toBe(true),
  );
  const change = calls.find((c) => c.method === "PATCH")!;
  expect(change.url).toBe("/api/memory/settings");
  expect(change.body).toMatchObject({
    expectedRevision: 4,
    settings: {
      review: { mode: "all_manual", scientificClaimsRequireHuman: true },
      dream: { updatePolicy: "suggest_only" },
    },
  });
  expect(calls.every((c) => !c.url.includes("cwd="))).toBe(true);
});
it("shows settings conflicts instead of a saved notice", async () => {
  mount();
  await screen.findByRole("button", {
    name: "Review mode: Smart review (recommended)",
  });
  conflict = true;
  fireEvent.click(screen.getByRole("switch", { name: "Allow automatic recall" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Settings revision changed",
  );
  expect(screen.queryByText("Saved")).not.toBeInTheDocument();
});
it("is available in application Settings with global scope even when opened inside a project", async () => {
  useUiStore.getState().setSettingsSection("memory");
  mount(
    <SettingsDraftProvider>
      <SettingsContent scope="project" />
    </SettingsDraftProvider>,
  );
  await screen.findByRole("button", {
    name: "Review mode: Smart review (recommended)",
  });
  expect(screen.getByRole("tab", { name: "Memory" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    screen.getByText("All projects"),
  ).toBeInTheDocument();
  expect(
    screen.queryByLabelText("Allow recall in this project"),
  ).not.toBeInTheDocument();
});

it("loads configured models during first-time setup and autosaves the extraction model", async () => {
  memoryEnabled = false;
  mount();
  fireEvent.click(
    await screen.findByRole("switch", { name: "Enable Memory" }),
  );
  await screen.findByText("Saved");
  fireEvent.click(
    screen.getByRole("switch", {
      name: "Check increments after completed turns",
    }),
  );
  await screen.findByText("Saved");
  const model = screen.getByRole("button", {
    name: "Extraction model: Use default model",
  });
  fireEvent.pointerDown(model);
  fireEvent.click(model);
  fireEvent.click(
    await screen.findByRole("menuitemradio", { name: "Configured model" }),
  );
  await waitFor(() =>
    expect(
      calls.filter((c) => c.method === "PATCH").at(-1)?.body.settings,
    ).toMatchObject({
      enabled: true,
      extraction: { enabled: true, model: "configured/model" },
    }),
  );
});
