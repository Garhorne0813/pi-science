import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import i18n from "@/i18n";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import { apiRequest } from "@/lib/client/api";
import { ToolsPage } from "./ToolsPage";

const environment = {
  environment_id: "env-1",
  revision_id: "rev-1",
  display_name: "Python 3.11",
  language: "python",
  status: "ready",
  packages: [],
};

let binding: { revision_id?: string; display_name?: string; ready: boolean };

vi.mock("../../lib/client/api", () => ({ apiRequest: vi.fn() }));
vi.mock("../../lib/workspace", () => ({ useWorkspaceCwd: () => "proj" }));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  cleanup();
  binding = { ready: false };
  vi.mocked(apiRequest).mockReset();
  vi.mocked(apiRequest).mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url === "/api/environments" && method === "GET") return { environments: [environment] };
    if (url.startsWith("/api/environments/workspace")) {
      if (method === "PUT") binding = { revision_id: "rev-1", display_name: "Python 3.11", ready: true };
      return binding;
    }
    if (url.startsWith("/api/settings/subagents")) return { agents: [] };
    if (url.startsWith("/api/settings/skills")) return { configured: true, skills: [], workspaces: ["proj"] };
    if (url.startsWith("/api/mcp/connectors")) return { connectors: [] };
    throw new Error(`unexpected request: ${method} ${url}`);
  });
  useRuntimeStore.setState({ cwd: "proj", sessions: [], activeSessionId: null });
  useUiStore.setState({ settingsOpen: false, settingsScope: null });
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/workspace/proj/tools"]}>
        <Routes>
          <Route path="/workspace/:cwd/tools" element={<ToolsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ToolsPage environment inventory", () => {
  it("updates the rail and detail immediately after binding", async () => {
    mount();
    expect(await screen.findByText("Environments: 1 · No workspace binding")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Manage environments" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use for this project" }));
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith(
      "/api/environments/workspace?cwd=proj",
      expect.objectContaining({ method: "PUT", body: expect.stringContaining('"revision_id":"rev-1"') }),
    ));
    expect(await screen.findByText("Environments: 1 · Bound: Python 3.11")).toBeInTheDocument();
    expect(await screen.findByText("Active")).toBeInTheDocument();
  });

  it("surfaces failed environment revisions in the inventory", async () => {
    environment.status = "failed";
    try {
      mount();
      expect(await screen.findByText("Environments: 1 · No workspace binding · 1 needs attention")).toBeInTheDocument();
    } finally {
      environment.status = "ready";
    }
  });

  it("labels a bound environment that is not ready", async () => {
    binding = { revision_id: "rev-1", display_name: "Python 3.11", ready: false };
    mount();
    expect(await screen.findByText("Environments: 1 · Bound: Python 3.11 (not ready)")).toBeInTheDocument();
  });
});
