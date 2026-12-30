import { SettingsSelectMenu } from "./SettingsSelectMenu";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { Section } from "./Section";

type Profile = "analysis" | "mcp";
type Rule = { domain: string; profile: Profile; decision: "allow" | "deny"; createdAt: string };
const policyGroups = [
  ["defaults", "defaultDomains"],
  ["allow", "allowedDomains"],
  ["deny", "deniedDomains"],
] as const;

type NetworkSettings = {
  revision: number;
  networkPreset?: "shared-analysis";
  defaultsVersion?: number;
  rules: Rule[];
  profiles: Record<
    Profile,
    { defaultDomains?: string[]; allowedDomains: string[]; deniedDomains: string[] }
  >;
};

export function NetworkTab() {
  const { t } = useTranslation();
  const addressHelpId = useId();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<NetworkSettings | null>(null);
  const [profile, setProfile] = useState<Profile>("analysis");
  const [domain, setDomain] = useState("");
  const [decision, setDecision] = useState<"allow" | "deny">("allow");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    apiRequest<NetworkSettings>("/api/settings/network")
      .then((value) => {
        if (active)
          setData((current) => (current && current.revision > value.revision ? current : value));
      })
      .catch((reason) => {
        if (active) setError(String(reason.message ?? reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [setData]);
  async function mutate(method: "POST" | "DELETE", body: unknown) {
    setBusy(true);
    setError(null);
    try {
      await apiRequest("/api/settings/network", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setData(await apiRequest<NetworkSettings>("/api/settings/network"));
      if (method === "POST") setDomain("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-7">
      <p className="text-ui-label leading-relaxed text-settings-secondary">
        {t("settings.network.description")}
      </p>
      {data?.networkPreset === "shared-analysis" && (
        <p className="text-ui-label leading-relaxed text-settings-secondary">
          {t("settings.network.sharedPreset")}
        </p>
      )}
      {error && (
        <p role="alert" className="text-ui-label text-error-text">
          {error}
        </p>
      )}
      {!data ? (
        loading ? (
          <p role="status">{t("common.loading")}</p>
        ) : null
      ) : (
        <>
          <Section title={t("settings.network.rules")}>
            <p className="text-xs leading-5 text-muted">{t("settings.network.scope")}</p>
            <details className="mb-3 mt-1 text-xs leading-5 text-muted">
              <summary className="w-fit cursor-pointer rounded-small text-link focus-visible:outline-2 focus-visible:outline-accent">
                {t("settings.network.addressDetails")}
              </summary>
              <ul className="mt-2 list-disc space-y-1 ps-4">
                <li id={`${addressHelpId}-url`}>{t("settings.network.urlRule")}</li>
                <li id={`${addressHelpId}-host`}>{t("settings.network.hostRule")}</li>
                <li>{t("settings.network.tunnelRule")}</li>
              </ul>
            </details>
            <div className="@container">
              <form
                aria-label={t("settings.network.rules")}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3 @min-[36rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.85fr)_minmax(6rem,auto)_auto]"
                onSubmit={(event) => {
                  event.preventDefault();
                  void mutate("POST", { profile, domain, decision });
                }}
              >
                <div className="col-span-full flex min-w-0 flex-col gap-1 text-[13px] text-settings-secondary @min-[36rem]:col-span-1">
                  <span>{t("settings.network.profile")}</span>
                  <SettingsSelectMenu
                    variant="settings"
                    desktopValueAlign="start"
                    ariaLabel={t("settings.network.profile")}
                    value={profile}
                    disabled={busy}
                    onSelect={(next) => setProfile(next as Profile)}
                    options={[
                      {
                        value: "analysis",
                        label: t("settings.network.analysis"),
                        triggerLabel: t("settings.network.analysisShort"),
                      },
                      { value: "mcp", label: t("settings.network.mcp") },
                    ]}
                  />
                </div>
                <label className="col-span-full min-w-0 text-[13px] text-settings-secondary @min-[36rem]:col-span-1">
                  {t("settings.network.domain")}
                  <input
                    value={domain}
                    onChange={(event) => setDomain(event.target.value)}
                    aria-describedby={`${addressHelpId}-url ${addressHelpId}-host`}
                    disabled={busy}
                    maxLength={8192}
                    required
                    placeholder="https://api.example.org"
                    className="settings-field mt-1 block"
                  />
                </label>
                <div className="flex min-w-0 flex-col gap-1 text-[13px] text-settings-secondary">
                  <span>{t("settings.network.decision")}</span>
                  <SettingsSelectMenu
                    variant="settings"
                    ariaLabel={t("settings.network.decision")}
                    value={decision}
                    disabled={busy}
                    onSelect={(next) => setDecision(next as "allow" | "deny")}
                    options={["allow", "deny"].map((value) => ({
                      value,
                      label: t(`settings.network.${value}`),
                    }))}
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy || !domain.trim()}
                  className="settings-control rounded-input bg-accent-fill px-3 text-sm text-accent-fg disabled:opacity-50"
                >
                  {t("settings.network.save")}
                </button>
              </form>
            </div>
            <ul className="mt-4 divide-y divide-faint">
              {data.rules.map((rule) => (
                <li
                  key={`${rule.profile}:${rule.domain}`}
                  className="flex items-center justify-between gap-3 py-3 text-ui-label"
                >
                  <div className="min-w-0">
                    <span className="break-all font-mono">{rule.domain}</span>
                    <span className="ml-2 text-muted">{t(`settings.network.${rule.profile}`)}</span>
                    <span
                      className={
                        rule.decision === "deny" ? "ml-2 text-error-text" : "ml-2 text-ok-text"
                      }
                    >
                      {t(`settings.network.${rule.decision}`)}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`${t("settings.network.remove")} ${rule.domain}`}
                    onClick={() =>
                      void mutate("DELETE", { profile: rule.profile, domain: rule.domain })
                    }
                    className="settings-control shrink-0 rounded-input px-3 text-xs text-error-text hover:bg-surface-hover disabled:opacity-50"
                  >
                    {t("settings.network.remove")}
                  </button>
                </li>
              ))}
            </ul>
            {data.rules.length === 0 && (
              <p className="mt-3 text-ui-label text-muted">{t("settings.network.empty")}</p>
            )}
          </Section>
          <Section title={t("settings.network.operator")}>
            <p className="mb-3 text-[13px] text-settings-secondary">
              {t("settings.network.operatorHelp")}
            </p>
            {(["analysis", "mcp"] as const).map((role) => (
              <details key={role} className="border-b border-faint">
                <summary className="settings-control cursor-pointer rounded-small py-2 text-sm font-medium text-text focus-visible:outline-2 focus-visible:outline-accent">
                  {t(`settings.network.${role}`)}
                </summary>
                <div className="grid gap-4 pb-4 sm:grid-cols-3">
                  {policyGroups.map(([label, key]) => {
                    const domains = data.profiles[role][key] ?? [];
                    return (
                      <div key={key} className="min-w-0">
                        <h3 className="text-xs font-medium text-muted">
                          {t(`settings.network.${label}`, { version: data.defaultsVersion ?? 1 })}
                        </h3>
                        {domains.length > 0 ? (
                          <ul className="mt-1 space-y-1 text-xs">
                            {domains.map((domain) => (
                              <li key={domain} className="font-mono [overflow-wrap:anywhere]">
                                {domain}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="mt-1 text-xs text-muted">—</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </details>
            ))}
          </Section>
        </>
      )}
    </div>
  );
}
