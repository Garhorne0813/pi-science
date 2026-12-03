import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { MemorySettings } from "@pi-science/contracts";
import { memoryRequest, useMemorySettings } from "../../lib/memory";
import { MemorySettingsForm } from "./MemorySettingsForm";

export function MemoryTab() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const settings = useMemorySettings();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function save(change: Partial<Pick<MemorySettings, "enabled" | "proactive">>) {
    if (!settings.data || saving) return;
    setSaving(true);
    setError("");
    const { revision, enabled, proactive } = settings.data;
    try {
      const next = await memoryRequest<MemorySettings>(null, "/settings", "PATCH", {
        expectedRevision: revision,
        settings: { enabled, proactive, ...change },
      });
      client.setQueryData(["memory", "settings"], next);
      await client.invalidateQueries({ queryKey: ["memory"] });
    } catch (cause) {
      setError(String(cause));
      await settings.refetch();
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-4">
      {settings.isPending && <p role="status">{t("common.loading")}</p>}
      {(error || settings.error) && (
        <p role="alert" className="text-error-text">
          {error || String(settings.error)}
        </p>
      )}
      {settings.data && <MemorySettingsForm value={settings.data} busy={saving} save={save} />}
    </div>
  );
}
