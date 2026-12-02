import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import i18n from "../../i18n";
import { WorkspaceRail } from "./WorkspaceRail";
vi.mock("../../lib/memory", () => ({ useMemorySummary: () => ({ data: { pendingCount: 0 } }) }));
vi.mock("./workspace-navigation", () => ({ closeSidebarOnNarrow: vi.fn(), useNewWorkspaceConversation: () => vi.fn(), useWorkspaceSidebar: { getState: () => ({ showConversations: vi.fn() }) } }));
beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);
function OpeningSession() {
  const location = useLocation();
  return <output>{location.state?.currentSessionId ?? "Workspace entry"}</output>;
}

it.each([
  ["/workspace/project/session/session-A", "session-A"],
  ["/workspace/project", "Workspace entry"],
])("passes the opening session from %s separately from the browse URL", (path, expected) => {
  render(<MemoryRouter initialEntries={[path]}><WorkspaceRail cwd="project" /><OpeningSession /></MemoryRouter>);
  const link = screen.getByRole("link", { name: "Run history" });
  expect(link).toHaveAttribute("href", "/workspace/project/runs");
  fireEvent.click(link);
  expect(screen.getByRole("status")).toHaveTextContent(expected);
});
