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
            : { ...(savedSettings ?? settingsSchema.parse({ enabled: memoryEnabled })), revision },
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
it("autosaves owner-wide settings with the current revision", async () => {
  mount();
  fireEvent.click(await screen.findByRole("switch", { name: /Proactive memory/ }));
  await waitFor(() => expect(screen.getByRole("switch", { name: /Proactive memory/ })).not.toBeChecked());
  expect(calls.find((call) => call.method === "PATCH")).toEqual({
    url: "/api/memory/settings",
    method: "PATCH",
    body: { expectedRevision: 4, settings: { enabled: true, proactive: false } },
  });
});
it("reloads settings on a revision conflict", async () => {
  conflict = true;
  mount();
  fireEvent.click(await screen.findByRole("switch", { name: /Memory enabled/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings revision changed");
  expect(screen.getByRole("switch", { name: /Memory enabled/ })).toBeChecked();
});
