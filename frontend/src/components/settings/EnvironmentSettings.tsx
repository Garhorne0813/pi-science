import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, Plus, Trash2 } from "lucide-react";
import { apiRequest } from "../../lib/client/api";
import { useTranslation } from "react-i18next";

interface EnvironmentRevision {
  environment_id: string;
  revision_id: string;
  display_name: string;
  language: "python" | "r";
  status: "creating" | "ready" | "failed" | "archived";
  packages: string[];
  failure?: { message: string };
}

interface Binding { revision_id?: string; display_name?: string; ready: boolean }

export function EnvironmentSettings({ workspaceCwd }: { workspaceCwd: string | null }) {
  const { t } = useTranslation();
  const [environments, setEnvironments] = useState<EnvironmentRevision[]>([]);
  const [binding, setBinding] = useState<Binding | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const token = ++loadTokenRef.current;
    const [list, nextBinding] = await Promise.all([
      apiRequest<{ environments: EnvironmentRevision[] }>("/api/environments", { signal }),
      workspaceCwd
        ? apiRequest<Binding>(`/api/environments/workspace?cwd=${encodeURIComponent(workspaceCwd)}`, { signal })
        : Promise.resolve(null),
    ]);
    if (signal?.aborted || token !== loadTokenRef.current) return;
    setEnvironments(list.environments);
    setBinding(nextBinding);
  }, [workspaceCwd]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((cause) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      controller.abort();
      loadTokenRef.current += 1;
    };
  }, [load]);

  const create = async () => {
    setBusy("create"); setError(null);
    try {
      await apiRequest("/api/environments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: `analysis-${Date.now()}`, display_name: "Analysis", language: "python" }) });
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(null); }
  };

  const remove = async (revisionId: string) => {
    setBusy(revisionId); setError(null);
    try {
      await apiRequest(`/api/environments/${encodeURIComponent(revisionId)}`, { method: "DELETE" });
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(null); }
  };

  const bind = async (revisionId: string) => {
    if (!workspaceCwd) return;
    setBusy(revisionId); setError(null);
    try {
      setBinding(await apiRequest<Binding>(`/api/environments/workspace?cwd=${encodeURIComponent(workspaceCwd)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision_id: revisionId }) }));
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(null); }
  };

  return (
    <section className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div><h2 className="text-ui-body font-semibold tracking-[-0.015em] text-text">{t("settings.environments.title")}</h2><p className="mt-1 text-ui-caption text-muted">{t("settings.environments.description")}</p></div>
        <button type="button" onClick={() => void create()} disabled={busy !== null} className="flex h-10 items-center gap-1.5 rounded-input bg-accent-fill px-3.5 text-ui-caption font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50">{busy === "create" ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} {t("settings.environments.new")}</button>
      </div>
      {error && <p role="alert" className="rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">{error}</p>}
      <div className="settings-studio-card overflow-hidden rounded-card">
        {environments.length === 0 ? <p className="p-5 text-ui-caption text-muted">{t("settings.environments.empty")}</p> : environments.map((environment) => {
          const active = binding?.revision_id === environment.revision_id;
          return <div key={environment.revision_id} className="flex items-center gap-3 border-b border-faint px-5 py-3.5 last:border-b-0">
            <div className="min-w-0 flex-1"><div className="flex items-baseline gap-2 text-ui-body font-medium text-text">{environment.display_name}<span className="font-mono text-ui-caption font-normal text-muted">· {environment.language}</span></div><p className="mt-1 truncate font-mono text-ui-meta text-muted">{environment.revision_id} · {environment.packages.join(" ")}</p>{environment.failure && <p className="mt-1 text-ui-caption text-error-text">{environment.failure.message}</p>}</div>
            {active ? <span className="flex items-center gap-1 text-ui-caption font-medium text-ok-text"><Check size={13} /> {t("settings.environments.active")}</span> : workspaceCwd && environment.status === "ready" ? <button type="button" disabled={busy !== null} onClick={() => void bind(environment.revision_id)} className="min-h-9 rounded-input border border-border bg-surface-raised px-3 text-ui-caption text-text transition-colors hover:border-strong hover:bg-surface-hover disabled:opacity-50">{busy === environment.revision_id ? t("settings.environments.switching") : t("settings.environments.use")}</button> : environment.status === "failed" || environment.status === "archived" ? <button type="button" disabled={busy !== null} onClick={() => void remove(environment.revision_id)} className="flex min-h-9 items-center gap-1 rounded-input border border-error/30 px-2.5 text-ui-caption text-error-text transition-colors hover:bg-error/10 disabled:opacity-50">{busy === environment.revision_id ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} {t("common.delete")}</button> : <span className="text-ui-caption text-muted">{environment.status}</span>}
          </div>;
        })}
      </div>
    </section>
  );
}
