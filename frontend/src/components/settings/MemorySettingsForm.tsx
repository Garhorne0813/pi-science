import { useTranslation } from "react-i18next";
import type { MemorySettings } from "@pi-science/contracts";

export function MemorySettingsForm({
  value,
  busy,
  save,
}: {
  value: MemorySettings;
  busy: boolean;
  save: (change: Partial<Omit<MemorySettings, "revision">>) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2" aria-busy={busy}>
      {(["enabled", "proactive"] as const).map((field) => (
        <label
          key={field}
          className="flex items-center justify-between gap-3 rounded-card border border-faint px-4 py-3"
        >
          <span>
            <span className="block text-ui-label font-medium">
              {t(`memory.settingsSwitch.${field}`)}
            </span>
            <span className="block text-ui-caption text-muted">
              {t(`memory.settingsHint.${field}`)}
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={value[field]}
            disabled={busy}
            onChange={(event) => save({ [field]: event.target.checked })}
          />
        </label>
      ))}
    </div>
  );
}
