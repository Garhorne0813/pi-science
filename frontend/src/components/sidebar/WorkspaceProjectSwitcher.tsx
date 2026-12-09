import { useQuery } from "@tanstack/react-query";
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Activity, Check, ChevronDown, FolderOpen, LayoutGrid } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { queryClient } from "../../lib/client/query-client";
import { workspacePathLeaf } from "../../lib/workspace";
import { closeSidebarOnNarrow } from "./workspace-navigation";

type WorkspaceChoice = { name: string; path: string; last_modified: string; last_activity_at?: string };

export function WorkspaceProjectSwitcher({ cwd }: { cwd: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data = [] } = useQuery({
    queryKey: ["workspaces"],
    queryFn: ({ signal }) => apiRequest<WorkspaceChoice[]>("/api/workspaces", { signal }),
    staleTime: 30_000,
  }, queryClient);
  const recent = [...data]
    .sort((a, b) => Date.parse(b.last_activity_at ?? b.last_modified) - Date.parse(a.last_activity_at ?? a.last_modified))
    .slice(0, 6);
  const open = (path: string) => {
    navigate(path);
    closeSidebarOnNarrow();
  };

  return (
    <DropdownMenu
      placement="below"
      alignment="start"
      menuWidth={240}
      renderTrigger={(triggerProps) => (
        <button
          {...triggerProps}
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-input px-2 py-1.5 text-left text-text transition-colors hover:bg-surface-hover"
          aria-label={t("projects.switchProject")}
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-input bg-surface-2 text-muted"><FolderOpen size={15} /></span>
          <span className="min-w-0 flex-1 truncate text-ui-body font-semibold tracking-[-0.015em]">{workspacePathLeaf(cwd)}</span>
          <ChevronDown size={15} className="shrink-0 text-muted" />
        </button>
      )}
    >
      {recent.map((workspace) => (
        <DropdownMenuItem
          key={workspace.path}
          icon={<Check size={14} className={workspace.path === cwd ? "text-accent" : "invisible"} />}
          label={workspace.name || workspacePathLeaf(workspace.path)}
          onClick={() => open(`/workspace/${encodeURIComponent(workspace.path)}`)}
        />
      ))}
      {recent.length > 0 && <DropdownMenuDivider />}
      <DropdownMenuItem
        icon={<Activity size={14} />}
        label={t("runs.allExecutions")}
        onClick={() => open(`/workspace/${encodeURIComponent(cwd)}/runs`)}
      />
      <DropdownMenuItem
        icon={<LayoutGrid size={14} />}
        label={t("projects.manageAll")}
        onClick={() => open("/")}
      />
    </DropdownMenu>
  );
}
