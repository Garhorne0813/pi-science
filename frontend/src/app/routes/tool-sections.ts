import { Bot, Boxes, Unplug, WandSparkles, type LucideIcon } from "lucide-react";

export type ToolSection = "agents" | "skills" | "mcp" | "environment";

export interface ToolSectionDefinition {
  id: ToolSection;
  titleKey: string;
  descriptionKey: string;
  icon: LucideIcon;
  keywords: string[];
}

/** The real capability managers that already exist in Settings. A section is
 *  listed here only when an existing manager backs it. */
export const TOOL_SECTIONS: ToolSectionDefinition[] = [
  {
    id: "agents",
    titleKey: "settings.subagents.title",
    descriptionKey: "tools.section.agents",
    icon: Bot,
    keywords: ["agent", "agents", "subagent", "subagents", "delegation", "智能体", "子智能体", "代理", "委派"],
  },
  {
    id: "skills",
    titleKey: "skills.title",
    descriptionKey: "tools.section.skills",
    icon: WandSparkles,
    keywords: ["skill", "skills", "import", "dependency", "validation", "技能", "导入", "依赖", "校验"],
  },
  {
    id: "mcp",
    titleKey: "settings.mcp",
    descriptionKey: "tools.section.mcp",
    icon: Unplug,
    keywords: ["mcp", "connector", "connectors", "authentication", "permission", "tool", "连接器", "认证", "权限", "工具"],
  },
  {
    id: "environment",
    titleKey: "settings.environments",
    descriptionKey: "tools.section.environment",
    icon: Boxes,
    keywords: ["environment", "environments", "compute", "kernel", "software", "capability", "capabilities", "web search", "环境", "计算", "内核", "软件", "能力", "网页搜索"],
  },
];

export function isToolSection(value: string | null): value is ToolSection {
  return TOOL_SECTIONS.some((section) => section.id === value);
}

export function matchesToolQuery(
  section: ToolSectionDefinition,
  query: string,
  t: (key: string) => string,
): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return true;
  return [t(section.titleKey), t(section.descriptionKey), ...section.keywords]
    .some((value) => value.toLocaleLowerCase().includes(normalized));
}
