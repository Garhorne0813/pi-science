import type { McpConnector } from "@pi-science/contracts";

const prefix = "settings.mcpPage.";

export function mcpIssue(connector: McpConnector): string | undefined {
  if (connector.config_state === "invalid") return prefix + "invalidConfig";
  if (["needs-auth", "expired", "error"].includes(connector.auth_state)) {
    return prefix + "authState." + connector.auth_state;
  }
  if (connector.runtime_state === "error") return prefix + "connectionFailed";
}

export function mcpAvailability(connector: McpConnector): string {
  if (!connector.settings.enabled) return prefix + "runtimeState.disabled";
  const issue = mcpIssue(connector);
  if (issue) return issue;
  if (connector.runtime_state === "disabled" || connector.runtime_state === "unknown") {
    return prefix + (connector.runtime_config.lifecycle.startsWith("lazy") ? "onDemand" : "notChecked");
  }
  return prefix + "runtimeState." + connector.runtime_state;
}
