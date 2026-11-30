import { SettingsSaveBar } from "../SettingsSaveBar";
import { SettingsSaveMode } from "../SettingsSaveMode";
import { useSettingsDraftStatus } from "../SettingsDraftStatus";
import { useSettingsAutosave } from "../useSettingsAutosave";
import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "lucide-react";
import type { ModelSelection } from "@pi-science/contracts";
import { modelSelectionApi, modelSelectionKeys } from "../../../lib/model-selection";
import { queryClient } from "../../../lib/client/query-client";
import { clampThinkingLevel } from "../../../lib/client/pi-science-client";
import { SettingsSelectMenu } from "../SettingsSelectMenu";
import { SettingsRow } from "../SettingsRow";

export function DefaultModelSelection({ scope = null, onCommitted, onOpenModels }: { scope?: string | null; onCommitted?: () => Promise<void>; onOpenModels?: () => void }) {
  const { t } = useTranslation();
  const defaults = useQuery({ queryKey: modelSelectionKeys.default, queryFn: ({ signal }) => modelSelectionApi.readDefault({ signal }), staleTime: 0 }, queryClient);
  const catalog = useQuery(modelSelectionApi.catalogQuery(scope), queryClient);
  const index = useMemo(() => {
    const models = catalog.data?.available_models ?? [];
    return { byId: new Map(models.map((model) => [model.id, model])), options: models.map((model) => ({ value: model.id, label: model.label || model.id })) };
  }, [catalog.data]);
  const [draft, setDraft] = useState<ModelSelection | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const refreshVersion = useRef(0);
  const base = defaults.data?.selection;
  const selected = draft ?? base;
  const model = selected?.model ? index.byId.get(selected.model) : undefined;
  const configured = base?.model ? index.byId.get(base.model) : undefined;
  const levels = model?.thinking_levels?.length ? model.thinking_levels : ["off"];
  const dirty = Boolean(draft && (draft.model !== base?.model || draft.thinking !== base?.thinking));
  useSettingsDraftStatus("agent:model", dirty);
  const edit = (selection: ModelSelection) => { setDraft(selection); setSaved(false); setError(null); };
  const refresh = async () => {
    const version = ++refreshVersion.current;
    setSyncWarning(null);
    try { await onCommitted?.(); }
    catch (cause) { if (version === refreshVersion.current) setSyncWarning(cause instanceof Error ? cause.message : String(cause)); }
  };
  const save = async () => {
    if (!draft || saving) return;
    setSaving(true); setError(null); setSyncWarning(null);
    try {
      await modelSelectionApi.saveDefault(draft, scope);
      setDraft(null); setSaved(true);
      // The PUT acknowledgement commits the selection. Context refresh is a
      // separate best-effort operation and cannot turn success into failure.
      void refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setSaving(false); }
  };
  useSettingsAutosave(dirty && base && !saving && !error ? JSON.stringify(draft) : null, save);
  const loadError = defaults.error ?? catalog.error;
  return <section aria-labelledby="agent-model-title" className="settings-studio-card rounded-card p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-2.5">
          <h3 id="agent-model-title" className="text-ui-body font-semibold tracking-[-0.015em] text-text">{t("settings.agent.activeModelTitle")}</h3>
          <SettingsSaveMode automatic />
        </div>
        <p className="mt-1 text-ui-caption leading-relaxed text-muted">{t("settings.redesign.modelSelectionHelp")}</p>
      </div>
      {onOpenModels && <button type="button" onClick={onOpenModels} className="flex min-h-9 items-center gap-1.5 rounded-input px-2.5 text-ui-caption font-medium text-link transition-colors hover:bg-accent-soft/60">{t("settings.redesign.manageModels")}<ArrowRight size={14} /></button>}
    </div>
    <div className="mt-4 divide-y divide-faint border-y border-faint">
      {loadError && <p role="alert" className="py-2 text-ui-caption text-error-text">{loadError.message}<button type="button" onClick={() => void (defaults.error ? defaults.refetch() : catalog.refetch())} className="ml-2 min-h-9 px-2 text-link">{t("settings.redesign.retryLoad")}</button></p>}
      {catalog.data && base?.model && !configured && <p role="alert" className="py-2 text-ui-caption text-error-text">{t("settings.redesign.modelUnavailable")}</p>}
      <SettingsRow label={t("settings.model.defaultLabel")}>
        <SettingsSelectMenu className="w-64 max-w-full" ariaLabel={t("settings.model.defaultLabel")} variant="field" value={selected?.model ?? ""} options={index.options} disabled={!base || saving || index.options.length === 0} placeholder={selected?.model || t("settings.model.select")} searchable maxVisibleOptions={50} moreResultsLabel={t("settings.selection.refineSearch")} searchPlaceholder={t("settings.model.searchPlaceholder")} emptyMessage={t("settings.model.searchEmpty")} onSelect={(id) => {
          const next = index.byId.get(id);
          edit({ model: id, thinking: clampThinkingLevel(selected?.thinking ?? "off", next?.thinking_levels ?? ["off"]) as ModelSelection["thinking"] });
        }} />
      </SettingsRow>
      <SettingsRow label={t("settings.model.thinking")}>
        <SettingsSelectMenu className="w-64 max-w-full" ariaLabel={t("settings.model.thinking")} variant="field" value={selected?.thinking ?? "off"} options={levels.map((level) => ({ value: level, label: t(`settings.thinking.${level}`, { defaultValue: level }) }))} disabled={!model || saving} onSelect={(thinking) => edit({ model: selected?.model ?? null, thinking: thinking as ModelSelection["thinking"] })} />
      </SettingsRow>
    </div>
    {error && <p role="alert" className="mt-3 text-ui-caption text-error-text">{error}</p>}
    {saved && !syncWarning && <p role="status" className="mt-3 text-ui-caption text-muted">{t("settings.selection.saved")}</p>}
    {syncWarning && <p role="status" className="mt-3 text-ui-caption text-muted">{t("settings.selection.syncWarning", { error: syncWarning })}<button type="button" onClick={() => void refresh()} className="ml-2 min-h-9 px-2 text-link">{t("settings.redesign.retryLoad")}</button></p>}
    <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
      <button type="button" disabled={!base || saving || !selected?.model} onClick={() => edit({ model: null, thinking: "off" })} className="min-h-9 rounded-input px-3 text-ui-caption text-muted transition-colors hover:bg-surface-hover hover:text-text disabled:opacity-40">{t("settings.selection.clearDefault")}</button>
    </div>
    <SettingsSaveBar dirty={dirty} busy={saving} saved={saved} failed={Boolean(error)} onDiscard={() => { setDraft(null); setError(null); }} onRetry={() => void save()} />
  </section>;
}
