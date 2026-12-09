import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import i18n from "@/i18n";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import { ToolsPage } from "./ToolsPage";

vi.mock("../../lib/workspace", () => ({
  useRequiredWorkspaceCwd: () => "proj",
}));

vi.mock("../../components/settings/SubagentSettings", () => ({
  SubagentSettings: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="agents-panel">agents:{workspaceCwd}</div>,
}));
vi.mock("../../components/settings/SkillsTab", () => ({
  SkillsTab: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="skills-panel">skills:{workspaceCwd}</div>,
}));
vi.mock("../../components/settings/MCPTab", () => ({
  MCPTab: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="mcp-panel">mcp:{workspaceCwd}</div>,
}));
vi.mock("../../components/settings/EnvironmentSettings", () => ({
  EnvironmentSettings: ({ workspaceCwd }: { workspaceCwd: string }) => <div data-testid="environment-panel">environment:{workspaceCwd}</div>,
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function mount(entry = "/workspace/proj/tools") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/workspace/:cwd/tools" element={<><ToolsPage /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  useRuntimeStore.setState({ cwd: "proj", sessions: [], activeSessionId: null });
  useUiStore.setState({ settingsOpen: false, settingsScope: null });
});

describe("ToolsPage", () => {
  it("lists the real capability categories and filters them by search", () => {
    mount();

    expect(screen.getByRole("heading", { name: "Research tools" })).toBeInTheDocument();
    for (const name of [/Project Subagents/, /Skills/, /MCP connectors/, /Project environment/]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }

    fireEvent.change(screen.getByRole("searchbox", { name: "Search research tools" }), { target: { value: "connector" } });
    expect(screen.getByRole("button", { name: /MCP connectors/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Project Subagents/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Project environment/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search research tools" }), { target: { value: "nothing-here" } });
    expect(screen.getByText("No research tools match your search.")).toBeInTheDocument();
  });

  it("opens a category, focuses its heading, and returns to the directory", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: /Skills/ }));

    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=skills");
    expect(await screen.findByTestId("skills-panel")).toHaveTextContent("skills:proj");
    expect(screen.getByRole("heading", { name: "Skills", level: 2 })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "All research tools" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools");
    expect(screen.getByRole("searchbox", { name: "Search research tools" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search research tools" })).toHaveFocus());
  });

  it("deep-links a category and ignores unknown sections", async () => {
    mount("/workspace/proj/tools?section=mcp");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");
    cleanup();

    mount("/workspace/proj/tools?section=unknown");
    expect(screen.getByRole("searchbox", { name: "Search research tools" })).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-panel")).not.toBeInTheDocument();
  });

  it("keeps web search in Settings and routes the MCP action inside the hub", async () => {
    const openSettings = vi.fn();
    useUiStore.setState({ openSettings });
    mount("/workspace/proj/tools?section=environment");
    expect(await screen.findByTestId("environment-panel")).toHaveTextContent("environment:proj");

    fireEvent.click(screen.getByRole("button", { name: "Web access" }));
    expect(openSettings).toHaveBeenCalledWith("proj", "web-search");

    fireEvent.click(screen.getByRole("button", { name: "Manage MCP connectors" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/workspace/proj/tools?section=mcp");
    expect(await screen.findByTestId("mcp-panel")).toHaveTextContent("mcp:proj");
  });
});
