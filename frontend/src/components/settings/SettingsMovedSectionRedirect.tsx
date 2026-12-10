import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useUiStore } from "../../lib/ui";
import { movedToolSection, researchToolsPath } from "../../lib/settings/settings-sections";

/** Keeps old openSettings(scope, "skills" | "mcp" | "capabilities" |
 *  "environments") callers working now that those tabs live in Research tools.
 *  Mounted inside the router; SettingsDialog itself stays router-agnostic. */
export function SettingsMovedSectionRedirect() {
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const settingsScope = useUiStore((s) => s.settingsScope);
  const settingsSection = useUiStore((s) => s.settingsSection);
  const closeSettings = useUiStore((s) => s.closeSettings);
  const navigate = useNavigate();
  const moved = movedToolSection(settingsSection);

  useEffect(() => {
    if (!settingsOpen || !moved) return;
    const target = researchToolsPath(settingsScope, moved);
    closeSettings();
    navigate(target, { replace: true });
  }, [settingsOpen, moved, settingsScope, closeSettings, navigate]);

  return null;
}
