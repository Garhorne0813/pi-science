import { SettingsSaveMode } from "./SettingsSaveMode";
import { useSettingsDraftStatus } from "./SettingsDraftStatus";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { settingsApi } from "../../lib/settings";
import { SettingsToggle } from "./SettingsToggle";
import { SettingsRow } from "./SettingsRow";
import { SettingsSelectMenu } from "./SettingsSelectMenu";
import { SettingsSaveBar } from "./SettingsSaveBar";
import { Section } from "./Section";
import { useSettingsAutosave } from "./useSettingsAutosave";

type WebSettings = { search_enabled: boolean; fetch_enabled: boolean; provider: string; api_keys: Record<string, boolean> };
const providers = ["auto", "exa", "brave", "tavily", "perplexity", "jina", "deepseek"];

export function WebSearchTab() {
  const { t } = useTranslation();
  const [data, setData] = useState<WebSettings | null>(null);
  const [base, setBase] = useState<WebSettings | null>(null);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    apiRequest<{ web_access: WebSettings }>("/api/settings/web-access")
      .then((value) => { if (active) { setData(value.web_access); setBase(value.web_access); } })
      .catch((reason) => { if (active) setError(String(reason.message ?? reason)); });
    return () => { active = false; };
  }, []);
  const dirty = Boolean(data && base && (data.search_enabled !== base.search_enabled || data.fetch_enabled !== base.fetch_enabled || data.provider !== base.provider));
  // The credential draft belongs to the provider it was typed for: switching
  // providers shows that provider's own draft instead of carrying one key
  // across providers or discarding the unsaved text.
  const key = data ? keyDrafts[data.provider] ?? "" : "";
  useSettingsDraftStatus("web-search", dirty || Object.values(keyDrafts).some((value) => value.trim().length > 0));
  async function save(credential?: string) {
    if (!data || busy) return;
    const updatingKey = credential !== undefined;
    const submitted = (credential ?? "").trim();
    const provider = data.provider;
    setBusy(true); setError(null); setSaved(false);
    if (!updatingKey) setFailed(false);
    try {
      const result = await settingsApi.saveWebAccess<{ web_access: WebSettings }>(updatingKey ? { api_keys: { [provider]: submitted } } : {
        search_enabled: data.search_enabled, fetch_enabled: data.fetch_enabled, provider: data.provider,
      });
      setBase(result.web_access);
      if (updatingKey) {
        setData((previous) => previous ? { ...previous, api_keys: result.web_access.api_keys } : result.web_access);
        // Clear only the draft that was submitted, comparing the same trimmed
        // form the request used; a newer key typed while the request was in
        // flight is a different draft.
        setKeyDrafts((previous) => (previous[provider] !== undefined && previous[provider].trim() === submitted ? { ...previous, [provider]: "" } : previous));
      } else setData(result.web_access);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      if (!updatingKey) setFailed(true);
    }
    finally { setBusy(false); }
  }
  useSettingsAutosave(dirty && !busy && !failed ? JSON.stringify(data) : null, save);
  function change(patch: Partial<WebSettings>) { setData((previous) => previous ? { ...previous, ...patch } : previous); setSaved(false); setFailed(false); }
  return <div className="space-y-5">
    <SettingsSaveMode automatic />
    <p className="text-ui-label leading-relaxed text-settings-secondary">{t("settings.webSearch.description")}</p>
    <p className="text-[13px] text-settings-secondary">{t("settings.consistency.webDependency")}</p>
    {error && <p role="alert" className="text-ui-label text-error-text">{error}</p>}
    {!data && !error && <p role="status">{t("common.loading")}</p>}
    {data && <div className="space-y-5">
      <Section title={t("settings.webSearch.tools")}>
        <div className="space-y-4">
          <SettingsRow label={t("settings.webSearch.searchEnabled")} inline><SettingsToggle label={t("settings.webSearch.searchEnabled")} checked={data.search_enabled} disabled={busy} onChange={(search_enabled) => change({ search_enabled })} /></SettingsRow>
          <SettingsRow label={t("settings.webSearch.fetchEnabled")} inline><SettingsToggle label={t("settings.webSearch.fetchEnabled")} checked={data.fetch_enabled} disabled={busy} onChange={(fetch_enabled) => change({ fetch_enabled })} /></SettingsRow>
        </div>
      </Section>
      {(data.search_enabled || data.fetch_enabled) && <Section title={t("settings.webSearch.provider")}>
        <SettingsRow label={t("settings.webSearch.provider")}>
          <SettingsSelectMenu variant="field" ariaLabel={t("settings.webSearch.provider")} value={data.provider} disabled={busy} onSelect={(provider) => change({ provider })} options={providers.map((provider) => ({ value: provider, label: provider === "auto" ? t("settings.webSearch.auto") : provider === "deepseek" ? "DeepSeek" : provider === "exa" ? "Exa" : provider === "jina" ? "Jina" : provider[0]!.toUpperCase() + provider.slice(1) }))} />
        </SettingsRow>
        <p className="mt-2 text-[13px] leading-relaxed text-settings-secondary">{t(data.provider === "deepseek" ? "settings.webSearch.deepseekHelp" : "settings.webSearch.providerHelp")}</p>
        {data.provider !== "auto" && <div className="mt-4 space-y-2">
          <label className="block text-ui-label">{t("settings.webSearch.apiKey")}<input type="password" autoComplete="new-password" value={key} disabled={busy} onChange={(event) => { const value = event.target.value; setKeyDrafts((previous) => ({ ...previous, [data.provider]: value })); setSaved(false); }} placeholder={t(data.api_keys[data.provider] ? "settings.webSearch.keyConfigured" : "settings.webSearch.keyEmpty")} className="mt-2 block w-full h-10 rounded-input border border-border bg-surface px-3 text-ui-label text-text" /></label>
          <div className="mt-2 flex flex-wrap gap-3">
            <button type="button" disabled={busy || !key.trim()} onClick={() => void save(key.trim())} className="text-ui-label text-link disabled:opacity-50">{t("settings.webSearch.updateKey")}</button>
            {data.api_keys[data.provider] && <button type="button" disabled={busy} onClick={() => void save("")} className="text-ui-label text-error-text disabled:opacity-50">{t("settings.webSearch.removeKey")}</button>}
          </div>
        </div>}
      </Section>}
      <SettingsSaveBar dirty={dirty} busy={busy} saved={saved} failed={failed} onDiscard={() => { setData(base); setSaved(false); setFailed(false); setError(null); }} onRetry={() => void save()} />
    </div>}
  </div>;
}
