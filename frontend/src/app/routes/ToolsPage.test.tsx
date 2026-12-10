import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import i18n from "@/i18n";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import { ToolsPage } from "./ToolsPage";

vi.mock("../../lib/client/api", () => ({
  apiRequest: vi.fn(async (url: string) => {
    if (url.startsWith("/api/settings/subagents")) {
      return { agents: [{ name: "reviewer", path: ".pi/agents/reviewer.md" }] };
    }
    if (url.startsWith("/api/settings/skills")) {
      return {
        configured: true,
        workspaces: [],
        skills: [
          { skill_id: "literature", name: "Literature review", enabled: true, effective: true, runtime_discoverable: true, validation: { valid: true } },
          { skill_id: "protein", name: "Protein structure", enabled: false, effective: true, runtime_discoverable: true, validation: { valid: false } },
        ],
      };
    }
    if (url.startsWith("/api/mcp/connectors")) {
      return { connectors: [{ connector_id: "mcp-1", runtime_state: "ready", config_state: "valid", error: null }] };
    }
    if (url.startsWith("/api/environments/workspace")) {
      return { revision_id: "rev-1", display_name: "Python 3.11", ready: true };
    }
    if (url.startsWith("/api/environments")) {
      return { environments: [{ revision_id: "rev-1", display_name: "Python 3.11", status: "ready" }] };
    }
    throw new Error(`unexpected request: ${url}`);
  }),
}));

const workspace = vi.hoisted(() => ({ cwd: "proj" as string | null }));
vi.mock("../../lib/workspace", () => ({
  useWorkspaceCwd: () => workspace.cwd,
}));

vi.mock("../../components/settings/SubagentSettings", () => ({
  SubagentSettings: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="agents-panel">agents:{workspaceCwd ?? "global"}</div>,
}));
vi.mock("../../components/settings/SkillsTab", () => ({
  SkillsTab: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="skills-panel">skills:{workspaceCwd ?? "global"}</div>,
}));
vi.mock("../../components/settings/MCPTab", () => ({
  MCPTab: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="mcp-panel">mcp:{workspaceCwd ?? "global"}</div>,
}));
vi.mock("../../components/settings/EnvironmentSettings", () => ({
  EnvironmentSettings: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="environment-panel">environment:{workspaceCwd ?? "global"}</div>,
}));

const clients: QueryClient[] = [];
const realOpenSettings = useUiStore.getState().openSettings;

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function mount(entry = "/workspace/proj/tools") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/workspace/:cwd/tools" element={<><ToolsPage /><LocationProbe /></>} />
          <Route path="/tools" element={<><ToolsPage /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function cards() {
  return within(document.querySelector("[data-tool-cards]") as HTMLElement);
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  cleanup();
  workspace.cwd = "proj";
  sessionStorage.clear();
  localStorage.clear();
  useRuntimeStore.setState({ cwd: "proj", sessions: [], activeSessionId: null });
  useUiStore.setState({ settingsOpen: false, settingsScope: null, openSettings: realOpenSettings });
});
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

describe("ToolsPage", () => {
  it("shows real inventory and filters the categories", async () => {
    mount();

    expect(screen.getByRole("heading", { name: "Research tools" })).toBeInTheDocument();
    expect(await cards().findByText("Subagents: 1")).toBeInTheDocument();
    expect(cards().getByText("1 of 2 enabled · 1 needs attention")).toBeInTheDocument();
    expect(cards().getByText("Connectors: 1")).toBeInTheDocument();
    expect(cards().getByText("Environments: 1 · Bound: Python 3.11")).toBeInTheDocument();
    expect(screen.getByText("4 of 4 tools")).toBeInTheDocument();

    const search = screen.getByRole("searchbox", { name: "Search tool categories" });
    fireEvent.change(search, { target: { value: "connector" } });
    expect(cards().getByRole("button", { name: /MCP connectors/ })).toBeInTheDocument();
    expect(cards().queryByRole("button", { name: /Project Subagents/ })).not.toBeInTheDocument();
    expect(cards().queryByRole("button", { name: /Project environment/ })).not.toBeInTheDocument();
    expect(screen.getByText("1 of 4 tools")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "nothing-here" } });
    expect(screen.getByText("No research tools match your search.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("4 of 4 tools")).toBeInTheDocument();
  });

  it("offers a global scope with only the capabilities that support it", async () => {
    workspace.cwd = null;
    mount("/tools");
    expect(screen.getByText("All projects")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to projects" })).toHaveAttribute("href", "/");
    expect(await cards().findByText("Environments: 1")).toBeInTheDocument();
    expect(cards().queryByRole("button", { name: /Project Subagents/ })).not.toBeInTheDocument();
    expect(screen.getByText("3 of 3 tools")).toBeInTheDocument();

    fireEvent.click(cards().getByRole("button", { name: "Manage skills" }));
    expect(await screen.findByTestId("skills-panel")).toHaveTextContent("skills:global");
  });

  it("focuses the search with slash and opens a category from its quick action", async () => {
    mount();
    await cards().findByText("Subagents: 1");
    const search = screen.getByRole("searchbox", { name: "Search tool categories" });
    fireEvent.keyDown(window, { key: "/" });
    expect(search).toHaveFocus();

    fireEvent.click(cards().getByRole("button", { name: "Manage skills" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=skills");
    expect(await screen.findByTestId("skills-panel")).toHaveTextContent("skills:proj");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Skills", level: 2 })).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "All research tools" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=overview");
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search tool categories" })).toHaveFocus());
  });

  it("restores the last category per workspace and keeps explicit views authoritative", async () => {
    mount("/workspace/proj/tools?section=mcp");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");
    cleanup();

    mount("/workspace/proj/tools");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=mcp"));

    fireEvent.click(screen.getByRole("button", { name: "All research tools" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=overview");
    expect(screen.queryByTestId("mcp-panel")).not.toBeInTheDocument();
    cleanup();

    mount("/workspace/proj/tools");
    expect(await screen.findByRole("searchbox", { name: "Search tool categories" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=overview"));
    cleanup();

    mount("/workspace/proj/tools?section=skills");
    expect(await screen.findByTestId("skills-panel")).toHaveTextContent("skills:proj");
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=skills");
    cleanup();

    workspace.cwd = "other";
    mount("/workspace/other/tools");
    expect(await screen.findByRole("searchbox", { name: "Search tool categories" })).toBeInTheDocument();
    expect(screen.queryByTestId("skills-panel")).not.toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/other/tools");
  });

  it("ignores a remembered category that is unavailable in the current scope", async () => {
    localStorage.setItem("pi-science.tools.view:global", "agents");
    workspace.cwd = null;
    mount("/tools");
    expect(await screen.findByRole("searchbox", { name: "Search tool categories" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/tools"));
    expect(screen.queryByTestId("agents-panel")).not.toBeInTheDocument();
  });

  it("deep-links a category and ignores unknown sections", async () => {
    mount("/workspace/proj/tools?section=mcp");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");
    expect((await screen.findAllByText("Connectors: 1")).length).toBeGreaterThan(0);
    cleanup();

    mount("/workspace/proj/tools?section=unknown");
    expect(screen.getByRole("searchbox", { name: "Search tool categories" })).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-panel")).not.toBeInTheDocument();
  });

  it("keeps web access in Settings and routes the MCP action inside the hub", async () => {
    const openSettings = vi.fn();
    useUiStore.setState({ openSettings });
    mount();

    await cards().findByText("Subagents: 1");
    fireEvent.click(cards().getByRole("button", { name: "Web access" }));
    expect(openSettings).toHaveBeenCalledWith("proj", "web-search");

    fireEvent.click(cards().getByRole("button", { name: "Manage connectors" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=mcp");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");

    fireEvent.click(screen.getByRole("button", { name: "All research tools" }));
    fireEvent.click(cards().getByRole("button", { name: "Manage environments" }));
    expect(await screen.findByTestId("environment-panel")).toHaveTextContent("environment:proj");
    fireEvent.click(screen.getByRole("button", { name: "Manage MCP connectors" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=mcp");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");
  });
});
