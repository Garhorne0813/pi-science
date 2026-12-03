import { useTranslation } from "react-i18next";
import { SettingsToggle } from "./SettingsToggle";
import { SettingsRow } from "./SettingsRow";
import { Section } from "./Section";
import type { MemorySettings } from "@pi-science/contracts";

export function MemorySettingsForm({
  value,
  busy,
  save,
}: {
  value: MemorySettings;
  busy: boolean;
  save: (change: Partial<Pick<MemorySettings, "enabled" | "proactive">>) => void;
}) {
  const { t } = useTranslation();
  return (
    <Section title={t("memory.title")}>
      {value.reauthorizationRequired && (
        <p role="status" className="text-ui-caption text-muted">{t("memory.reauthorizationRequired")}</p>
      )}
      <div className="divide-y divide-faint" aria-busy={busy}>
        {(["enabled", "proactive"] as const).map((field) => {
          const label = t(`memory.settingsSwitch.${field}`);
          return (
            <SettingsRow key={field} label={label} description={t(`memory.settingsHint.${field}`)} inline>
              <SettingsToggle label={label} checked={value[field]} disabled={busy} onChange={(checked) => save({ [field]: checked })} />
            </SettingsRow>
          );
        })}
      </div>
    </Section>
  );
}
