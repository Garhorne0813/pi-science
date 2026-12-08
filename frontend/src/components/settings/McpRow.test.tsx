import { beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { McpConnector } from "@pi-science/contracts";
import i18n from "../../i18n";
import { McpRow } from "./McpRow";

const connector: McpConnector = {
  connector_id: "mcp-long-name",
  name: "connector-with-a-very-long-machine-readable-name-that-must-not-cross-columns",
  display_name: "Connector with a very long display name that must stay inside the name column",
  description: "description-with-one-extremely-long-unbroken-token-that-must-not-cross-into-the-status-column",
  source: "custom",
  transport: "stdio",
  endpoint_url: null,
  command: "node",
  args: ["server.js"],
  socket_path: null,
  runtime_config: { lifecycle: "lazy", expose_resources: true, include_tools: [], exclude_tools: [], environment: {}, headers: {}, auth: "none", allow_private: false },
  credential_ref: null,
  revision: 1,
  created_at: 1,
  updated_at: 1,
  settings: { connector_id: "mcp-long-name", enabled: true, include_tools: [], exclude_tools: [], approval_mode: "ask", revision: 1, created_at: 1, updated_at: 1 },
  config_state: "valid",
  auth_state: "not-required",
  runtime_state: "ready",
  tool_count: 1,
  error: null,
};

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

function renderRow(overrides: Partial<McpConnector> = {}) {
  const onSelect = vi.fn();
  const onToggle = vi.fn();
  render(<ul><McpRow connector={{ ...connector, ...overrides }} busy={false} selected={false} actionsEnabled onSelect={onSelect} onToggle={onToggle} /></ul>);
  return { onSelect, onToggle };
}

describe("McpRow", () => {
  it("wraps long names and keeps the switch independent of the disclosure", async () => {
    const user = userEvent.setup();
    const { onSelect, onToggle } = renderRow();
    const expand = screen.getByRole("button", { name: `Show details for ${connector.display_name}` });
    const toggle = screen.getByRole("switch", { name: `Enable ${connector.display_name}` });

    expect(expand).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText(connector.display_name)).toHaveClass("[overflow-wrap:anywhere]");
    expect(screen.queryByText(connector.name)).not.toBeInTheDocument();
    expect(screen.queryByText(connector.description)).not.toBeInTheDocument();
    expect(screen.queryByText("Ready")).not.toBeInTheDocument();

    await user.tab();
    expect(expand).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledOnce();
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard(" ");
    expect(onToggle).toHaveBeenCalledWith(false);
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it.each([
    { enabled: true, state: "error", visible: true },
    { enabled: false, state: "error", visible: false },
    { enabled: true, state: "unknown", visible: false },
  ] as const)("only surfaces actionable issues on enabled rows ($enabled, $state)", ({ enabled, state, visible }) => {
    renderRow({ settings: { ...connector.settings, enabled }, runtime_state: state });
    expect(Boolean(screen.queryByText("Connection failed"))).toBe(visible);
  });
});
