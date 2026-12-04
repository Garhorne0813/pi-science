import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Loader2, MessageSquare, Package, Terminal } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { ProvenanceEnvironment, ProvenanceRecord } from "@pi-science/contracts";
import { listProvenance, readEnvLockfile } from "@/lib/provenance";
import { conversationSessionId } from "@/lib/conversation/session-route";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { CodeViewer } from "@/components/code-viewer/CodeViewer";
import { DiffView } from "@/components/code-viewer/DiffView";
import { cn } from "@/lib/ui";
import i18n from "@/i18n";

function packageSnapshot(
  env?: ProvenanceEnvironment,
): { hash: string; count: number } | null {
  if (!env) return null;
  if (env.packages) return env.packages;
  if (typeof env.packages_hash === "string" && typeof env.package_count === "number") {
    return { hash: env.packages_hash, count: env.package_count };
  }
  return null;
}

/**
 * The provenance History of one artifact: every recorded version with the code
 * that produced it, the tool, the model, and a link back to the originating
 * conversation. Data comes from `.pi-science/provenance.jsonl`.
 */
export function ProvenancePanel({ path, language, cwd: cwdOverride }: { path: string; language?: string; cwd?: string }) {
  const { t } = useTranslation();
  const runtimeCwd = useRuntimeStore((s) => s.cwd);
  const cwd = cwdOverride || runtimeCwd;
  const [records, setRecords] = useState<ProvenanceRecord[] | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  // The package lockfile currently shown, keyed by its content hash.
  const [lockfile, setLockfile] = useState<{ hash: string; text: string | null } | null>(null);
  const navigate = useNavigate();
  const currentSessionId = conversationSessionId(useLocation().pathname);
  const workspaceRoute = `/workspace/${encodeURIComponent(cwd)}`;

  // Toggle the pip-freeze lockfile for a snapshot hash; loads it lazily on open.
  const toggleLockfile = (hash: string) => {
    if (lockfile?.hash === hash) {
      setLockfile(null);
      return;
    }
    setLockfile({ hash, text: null });
    void readEnvLockfile(cwd, hash).then((text) =>
      setLockfile((cur) => (cur?.hash === hash ? { hash, text: text ?? "(lockfile unavailable)" } : cur)),
    );
  };

  useEffect(() => {
    const controller = new AbortController();
    setRecords(null);
    void listProvenance(cwd, path).then((r) => {
      if (controller.signal.aborted) return;
      setRecords(r); // backend returns newest first
      setExpanded(r.length > 0 ? r[0].version : null);

    });
    return () => {
      controller.abort();
    };
  }, [cwd, path]);

  if (records === null) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-muted">
        <Loader2 size={15} className="animate-spin" /> {t("provenance.loadingHistory")}
      </div>
    );
  }

  if (records.length === 0) {
    return (
      <div className="p-4 text-sm text-muted">
        {t("provenance.emptyPrefix", { name: path })}
      </div>
    );
  }

  return (
    <ul className="space-y-2 p-3">
      {records.map((r) => {
        const open = expanded === r.version;
        const packages = packageSnapshot(r.env);
        return (
          <li key={r.version} className="rounded-input border border-border bg-surface">
            <button
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm"
              onClick={() => setExpanded(open ? null : r.version)}
              aria-expanded={open}
            >
              {open ? (
                <ChevronDown size={14} className="shrink-0 text-muted" />
              ) : (
                <ChevronRight size={14} className="shrink-0 text-muted" />
              )}
              {/* eslint-disable-next-line i18next/no-literal-string -- "v" version-number prefix, not prose */}
              <span className="rounded bg-surface-2 px-1.5 text-xs font-medium text-text">
                v{r.version}
              </span>
              <span className="font-mono text-xs text-muted">{r.tool}</span>
              <span className="flex-1" />
              <span className="text-xs text-muted">{formatTs(r.ts)}</span>
            </button>
            {open && (
              <div className="space-y-2 border-t border-border px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  {r.model && (
                    <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono">{r.model}</span>
                  )}
                  {r.env && (
                    <span
                      className="rounded bg-surface-2 px-1.5 py-0.5 font-mono"
                      title={t("provenance.envTitle")}
                    >
                      {[r.env.python && `py ${r.env.python}`, r.env.platform, `app ${r.env.app}`]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                  {packages && (
                    <button
                      className={cn(
                        "flex items-center gap-1 rounded px-1.5 py-0.5 font-mono hover:bg-surface-2 hover:text-text",
                        lockfile?.hash === packages.hash && "bg-surface-2 text-text",
                      )}
                      onClick={() => toggleLockfile(packages.hash)}
                      title={t("provenance.lockfileTitle")}
                      aria-pressed={lockfile?.hash === packages.hash}
                    >
                      <Package size={11} /> {t("provenance.packageCount", { count: packages.count })}
                    </button>
                  )}
                  {r.log && <span className="truncate">{r.log}</span>}
                  <span className="flex-1" />
                  {r.sessionId && (
                    <button
                      className="flex items-center gap-1 text-link hover:underline"
                      onClick={() => navigate(`${workspaceRoute}/session/${encodeURIComponent(r.sessionId)}`)}
                    >
                      <MessageSquare size={12} /> {t("provenance.openConversationTitle")}
                    </button>
                  )}
                </div>
                {packages && lockfile?.hash === packages.hash && (
                  <div className="rounded-input border border-border bg-surface-2">
                    <div className="border-b border-border px-2.5 py-1 text-[11px] text-muted">
                      {t("provenance.pipFreezePrefix")}{t("provenance.packageCount", { count: packages.count })}
                    </div>
                    {lockfile.text === null ? (
                      <div className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted">
                        <Loader2 size={12} className="animate-spin" /> {t("provenance.loadingLockfile")}
                      </div>
                    ) : (
                      <pre className="max-h-48 overflow-auto px-2.5 py-2 font-mono text-[11px] leading-relaxed text-text">
                        {lockfile.text}
                      </pre>
                    )}
                  </div>
                )}
                {r.executionId && (
                  <div className="flex items-start gap-2 rounded-input border border-border bg-surface-2 px-2.5 py-2 text-xs text-muted">
                    <Terminal size={13} className="mt-0.5 shrink-0" />
                    <span className="min-w-0 break-all">
                      {t("provenance.producedByRunPrefix")}{" "}
                      <button
                        className="text-left font-mono text-link hover:underline"
                        onClick={() => navigate(`${workspaceRoute}/runs?execution=${encodeURIComponent(r.executionId!)}`, { state: { currentSessionId } })}
                        title={t("provenance.openRunTitle")}
                      >
                        {r.executionId}
                      </button>
                      {t("provenance.producedByRunSuffix")}
                    </span>
                  </div>
                )}
                {r.content ? (
                  <CodeViewer code={r.content} language={language} />
                ) : r.diff ? (
                  <DiffView diff={r.diff} className="max-h-80 overflow-y-auto" />
                ) : !r.executionId && (
                  <div className={cn("text-xs text-muted")}>
                    {t("provenance.contentNotCaptured")}
                  </div>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function formatTs(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleString(i18n.language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
