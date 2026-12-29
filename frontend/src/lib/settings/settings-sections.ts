export type SettingsSection =
  | "general"
  | "models"
  | "agent"
  | "memory"
  | "progress"
  | "skills"
  | "capabilities"
  | "web-search"
  | "network"
  | "host-grants"
  | "mcp"
  | "environments"
  | "compute";

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  "general",
  "models",
  "agent",
  "memory",
  "progress",
  "skills",
  "capabilities",
  "web-search",
  "network",
  "host-grants",
  "mcp",
  "environments",
  "compute",
];

export function isSettingsSection(value: string | null): value is SettingsSection {
  return SETTINGS_SECTIONS.includes(value as SettingsSection);
}

/** Settings sections that moved to the Research tools hub. They stay in the
 *  SettingsSection union so old deep links and openSettings callers can be
 *  redirected without breaking their input contract. */
export type MovedToolSection = "overview" | "skills" | "mcp" | "environment";

export function movedToolSection(
  section: SettingsSection | null | undefined,
): MovedToolSection | null {
  if (section === "skills") return "skills";
  if (section === "mcp") return "mcp";
  if (section === "environments") return "environment";
  if (section === "capabilities") return "overview";
  return null;
}

export function researchToolsPath(cwd: string | null, section?: MovedToolSection): string {
  const root = cwd ? `/workspace/${encodeURIComponent(cwd)}` : "";
  return `${root}/tools${section ? `?section=${section}` : ""}`;
}
