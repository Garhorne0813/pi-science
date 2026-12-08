import type { ReactNode } from "react";
import { Server } from "lucide-react";
import type { McpConnector } from "@pi-science/contracts";
import { useTranslation } from "react-i18next";
import { SettingsListItem } from "./SettingsListItem";
import { mcpIssue } from "./mcp-presentation";

export function McpRow({ connector, selected, busy, actionsEnabled, onSelect, onToggle, children }: {
  connector: McpConnector;
  selected: boolean;
  busy: boolean;
  actionsEnabled: boolean;
  onSelect: () => void;
  onToggle: (enabled: boolean) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const issue = connector.settings.enabled ? mcpIssue(connector) : undefined;
  return (
    <SettingsListItem
      name={connector.display_name}
      icon={Server}
      switchLabel={t("settings.mcpPage.enable", { name: connector.display_name })}
      expanded={selected}
      checked={connector.settings.enabled}
      disabled={!actionsEnabled}
      pending={busy}
      expandDisabled={!actionsEnabled}
      issue={issue ? t(issue) : undefined}
      onExpand={onSelect}
      onToggle={onToggle}
    >
      {children}
    </SettingsListItem>
  );
}
