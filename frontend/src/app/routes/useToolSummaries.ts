import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { environmentBindingQuery, environmentsQuery, mcpConnectorsQuery, settingsSkillsQuery, subagentsQuery } from "../../lib/settings";
import type { ToolSection } from "./tool-sections";

type SkillSummary = {
  enabled?: boolean;
  runtime_discoverable?: boolean;
  validation?: { valid?: boolean };
};

type SkillsResponse = { skills?: SkillSummary[] };

export interface ToolSectionSummary {
  /** Null while loading or after a failed read. */
  count: number | null;
  hint: string;
  /** Compact form for the category rail. */
  shortHint: string;
  state: "loading" | "ready" | "error";
  attention?: number;
}

/** Real inventory for the tool rail and cards. Every count comes from the same
 *  read the corresponding Settings manager uses; nothing is fabricated. */
export function useToolSummaries(cwd: string | null): Record<ToolSection, ToolSectionSummary> {
  const { t } = useTranslation();
  const agents = useQuery({ ...subagentsQuery(cwd ?? "", t("settings.subagents.loadError")), enabled: Boolean(cwd) });
  const skills = useQuery(settingsSkillsQuery<SkillsResponse>(cwd));
  const mcp = useQuery(mcpConnectorsQuery(t("settings.mcpPage.loadError")));
  const environments = useQuery(environmentsQuery);
  const binding = useQuery(environmentBindingQuery(cwd));

  const skillList = skills.data?.skills;
  const enabledSkills = skillList?.filter((skill) => skill.enabled !== false).length ?? 0;
  const skillAttention = skillList?.filter((skill) => skill.validation?.valid === false || skill.runtime_discoverable === false).length ?? 0;
  const connectorList = mcp.data?.connectors;
  const connectorAttention = connectorList?.filter((connector) =>
    connector.runtime_state === "error" || connector.config_state === "invalid" || Boolean(connector.error)).length ?? 0;
  const bindingLabel = binding.isPending
    ? t("common.loading")
    : binding.isError
      ? t("tools.summary.bindingUnavailable")
      : binding.data?.display_name
        ? binding.data.ready === false
          ? t("tools.summary.bindingNotReady", { name: binding.data.display_name })
          : t("tools.summary.binding", { name: binding.data.display_name })
        : t("tools.summary.noBinding");
  const bindingShort = binding.isPending
    ? t("common.loading")
    : binding.isError
      ? t("tools.summary.bindingUnavailable")
      : binding.data?.display_name
        ? binding.data.ready === false
          ? t("tools.short.bindingNotReady", { name: binding.data.display_name })
          : t("tools.summary.binding", { name: binding.data.display_name })
        : t("tools.short.unbound");

  const attention = (base: string, count: number) =>
    count > 0 ? `${base} · ${t("tools.summary.attention", { count })}` : base;
  const shortAttention = (base: string, count: number) =>
    count > 0 ? `${base} · ${t("tools.short.attention", { count })}` : base;

  const summarize = (
    query: { isPending: boolean; isError: boolean },
    count: number | null,
    hint: () => string,
    shortHint: string,
    attentionCount = 0,
  ): ToolSectionSummary => {
    if (query.isPending) return { count: null, hint: t("common.loading"), shortHint: t("common.loading"), state: "loading" };
    if (query.isError) return { count: null, hint: t("tools.summary.unavailable"), shortHint: t("tools.summary.unavailable"), state: "error" };
    return { count, hint: attention(hint(), attentionCount), shortHint, state: "ready", attention: attentionCount || undefined };
  };

  const environmentQuery = {
    isPending: environments.isPending || (Boolean(cwd) && binding.isPending),
    isError: environments.isError,
  };

  const agentCount = agents.data?.agents?.length ?? 0;
  const skillCount = skillList?.length ?? 0;
  const connectorCount = connectorList?.length ?? 0;
  const environmentCount = environments.data?.environments?.length ?? 0;
  const environmentAttention = environments.data?.environments?.filter((environment) => environment.status === "failed").length ?? 0;

  return {
    agents: cwd
      ? summarize(
        agents,
        agentCount,
        () => t("tools.summary.agents", { count: agentCount }),
        agentCount > 0 ? t("tools.short.defined", { count: agentCount }) : t("tools.short.none"),
      )
      : { count: null, hint: t("tools.summary.workspaceOnly"), shortHint: t("tools.short.workspaceOnly"), state: "ready" },
    skills: summarize(
      skills,
      skillCount,
      () => t("tools.summary.skills", { enabled: enabledSkills, count: skillCount }),
      shortAttention(skillCount > 0 ? t("tools.short.enabled", { enabled: enabledSkills, count: skillCount }) : t("tools.short.none"), skillAttention),
      skillAttention,
    ),
    mcp: summarize(
      mcp,
      connectorCount,
      () => t("tools.summary.mcp", { count: connectorCount }),
      shortAttention(connectorCount > 0 ? t("tools.short.configured", { count: connectorCount }) : t("tools.short.none"), connectorAttention),
      connectorAttention,
    ),
    environment: summarize(
      environmentQuery,
      environmentCount,
      () => cwd
        ? t("tools.summary.environment", { count: environmentCount }).concat(" · ", bindingLabel)
        : t("tools.summary.environment", { count: environmentCount }),
      cwd ? shortAttention(bindingShort, environmentAttention) : t("tools.summary.environment", { count: environmentCount }),
      environmentAttention,
    ),
  };
}
