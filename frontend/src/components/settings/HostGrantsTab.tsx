import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { Section } from "./Section";

type Mode = "ro" | "rw";
type Grant = { path: string; mode: Mode };
type Snapshot = {
  workspaceKey: string;
  revision: number;
  grants: Grant[];
  configured: Grant[];
};

export function HostGrantsTab({ cwd }: { cwd: string }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [path, setPath] = useState("");
  const [mode, setMode] = useState<Mode>("ro");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const resource = "/api/settings/host-grants";
  const query = `${resource}?cwd=${encodeURIComponent(cwd)}`;

  useEffect(() => {
    let active = true;
    apiRequest<Snapshot>(query)
      .then((value) => {
        if (active) setSnapshot(value);
      })
      .catch((cause: unknown) => {
        if (active) setError(String(cause));
      });
    return () => {
      active = false;
    };
  }, [query]);

  async function change(selected: string, value: Mode | null) {
    if (!snapshot || busy) return;
    setBusy(true);
    setError("");
    let saved = false;
    try {
      await apiRequest(resource, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          path: selected,
          mode: value,
          revision: snapshot.revision,
          workspaceKey: snapshot.workspaceKey,
        }),
      });
      saved = true;
      if (selected === path.trim()) setPath("");
    } catch (cause) {
      setError(String(cause));
    } finally {
      try {
        setSnapshot(await apiRequest<Snapshot>(query));
      } catch (cause) {
        if (saved) setError(String(cause));
      }
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <p className="text-ui-label text-settings-secondary">
        {t("settings.hostGrants.description")}
      </p>
      {error && (
        <p role="alert" className="text-error-text">
          {error}
        </p>
      )}
      {!snapshot && !error && <p role="status">{t("common.loading")}</p>}
      {snapshot && (
        <>
          <Section title={t("settings.hostGrants.managed")}>
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                void change(path.trim(), mode);
              }}
            >
              <label className="min-w-48 flex-1 text-settings-secondary">
                {t("settings.hostGrants.path")}
                <input
                  className="settings-field mt-1 block w-full font-mono"
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                  placeholder="/path/to/folder"
                  maxLength={4096}
                  disabled={busy}
                  required
                />
              </label>
              <label className="text-settings-secondary">
                {t("settings.hostGrants.mode")}
                <select
                  className="settings-field mt-1 block"
                  value={mode}
                  onChange={(event) => setMode(event.target.value as Mode)}
                  disabled={busy}
                >
                  <option value="ro">{t("settings.hostGrants.ro")}</option>
                  <option value="rw">{t("settings.hostGrants.rw")}</option>
                </select>
              </label>
              <button
                className="settings-control rounded-input bg-accent-fill px-3 text-accent-fg disabled:opacity-50"
                disabled={busy || !path.trim()}
                type="submit"
              >
                {t("settings.hostGrants.add")}
              </button>
            </form>
            {snapshot.grants.length === 0 && (
              <p className="mt-3 text-muted">{t("settings.hostGrants.empty")}</p>
            )}
            <ul className="mt-3 divide-y divide-border">
              {snapshot.grants.map((grant) => (
                <li key={grant.path} className="flex flex-wrap items-center gap-3 py-2">
                  <span className="min-w-40 flex-1 break-all font-mono">{grant.path}</span>
                  <select
                    className="settings-field"
                    aria-label={`${t("settings.hostGrants.mode")} ${grant.path}`}
                    value={grant.mode}
                    disabled={busy}
                    onChange={(event) => void change(grant.path, event.target.value as Mode)}
                  >
                    <option value="ro">{t("settings.hostGrants.ro")}</option>
                    <option value="rw">{t("settings.hostGrants.rw")}</option>
                  </select>
                  <button
                    type="button"
                    className="settings-control rounded-input px-3 text-error-text"
                    aria-label={`${t("settings.hostGrants.remove")} ${grant.path}`}
                    disabled={busy}
                    onClick={() => void change(grant.path, null)}
                  >
                    {t("settings.hostGrants.remove")}
                  </button>
                </li>
              ))}
            </ul>
          </Section>
          {snapshot.configured.length > 0 && (
            <Section title={t("settings.hostGrants.configured")}>
              <ul className="space-y-2">
                {snapshot.configured.map((grant) => (
                  <li key={grant.path} className="flex flex-wrap gap-3">
                    <span className="min-w-0 flex-1 break-all font-mono">{grant.path}</span>
                    <span className="text-muted">{t(`settings.hostGrants.${grant.mode}`)}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </div>
  );
}
