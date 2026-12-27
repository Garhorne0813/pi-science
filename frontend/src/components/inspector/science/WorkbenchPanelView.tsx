import { useCallback, useEffect, useState } from "react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { useTranslation } from "react-i18next";
import type { ScienceKind } from "@pi-science/contracts/viewers";
import type { Panel } from "@pi-science/contracts/workbench";
import { ViewerHost } from "./ViewerHost";
import type { CoordinateHub } from "./hub";
import type { Seen } from "./use-workbench-draft";
import { cameraStorageKey } from "./view-state";
import { sourceUrl, probe } from "./data";

export function WorkbenchPanelView({
  seen,
  hidden,
  cwd,
  board,
  revision,
  busy,
  onTableMismatch,
  onObserved,
  panel,
  hub,
}: {
  cwd: string;
  board: string;
  revision: number;
  busy: boolean;
  onTableMismatch: (panel: Panel) => void;
  onObserved: () => void;
  seen: Seen;
  hidden: boolean;
  panel: Panel;
  hub: CoordinateHub;
}) {
  const { t } = useTranslation();
  const url = sourceUrl(cwd, board, panel.source, revision);
  const densityUrl = panel.density && sourceUrl(cwd, board, panel.density, revision);
  const mappingUrl = panel.mapping && sourceUrl(cwd, board, panel.mapping, revision);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  // A new snapshot URL replaces the previous input. Never charge both versions.
  const bytes = [url, densityUrl, mappingUrl].reduce(
    (total, key) => total + (key ? (sizes[key] ?? 0) : 0),
    0,
  );
  const largeInput = bytes > 8 * 1024 * 1024;
  const [visited, setVisited] = useState(!hidden);
  useEffect(() => {
    if (!hidden) {
      setVisited(true);
      return;
    }
    if (largeInput) {
      setVisited(false);
      return;
    }
    // Release dormant workers and decoded data after a short tab-switch grace period.
    const timer = setTimeout(() => setVisited(false), 30000);
    return () => clearTimeout(timer);
  }, [hidden, largeInput]);
  const [content, setContent] = useState<{ url: string; hash: string }>();
  const observe = useCallback(
    (url: string, hash: string, etag: string | null, size: number) => {
      setSizes((prev) => (prev[url] === size ? prev : { ...prev, [url]: size }));
      const previous = seen.get(panel.id + url);
      seen.set(panel.id + url, { hash, etag });
      if (previous?.hash !== hash || previous?.etag !== etag) onObserved();
      if (panel.viewerId === "science.table") {
        setContent({ url, hash });
      }
    },
    [panel.id, panel.viewerId, seen, onObserved],
  );
  const tableHash = content?.url === url ? content.hash : undefined;
  useEffect(() => {
    if (!busy && tableHash && panel.anchorSha256 && panel.tableSha256 !== tableHash)
      onTableMismatch(panel);
  }, [busy, tableHash, panel, onTableMismatch]);
  const [stale, setStale] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    setStale(false);
  }, [url, densityUrl, mappingUrl, reload]);
  useEffect(() => {
    const abort = new AbortController();
    const urls = [
      !panel.density?.sha256 && densityUrl,
      !panel.source.sha256 && url,
      !panel.mapping?.sha256 && mappingUrl,
    ].filter((v): v is string => !!v);
    if (hidden || !visited || !urls.length) return;
    let baseline: string[] | undefined;
    async function check() {
      try {
        const tags = await Promise.all(urls.map((u) => probe(u, abort.signal)));
        if (abort.signal.aborted) return;
        if (
          tags.some((tag, i) => {
            const loaded = seen.get(panel.id + urls[i])?.etag;
            return tag && loaded && tag !== loaded;
          })
        )
          setStale(true);
        if (!baseline) baseline = tags.map((tag) => tag ?? "");
        else if (tags.some((tag, i) => tag && tag !== baseline![i])) setStale(true);
      } catch {
        if (!abort.signal.aborted) setStale(true);
      }
    }
    void check();
    const timer = setInterval(() => void check(), 10000);
    window.addEventListener("focus", check);
    return () => {
      abort.abort();
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [
    url,
    mappingUrl,
    densityUrl,
    panel.density?.sha256,
    reload,
    seen,
    panel.id,
    visited,
    hidden,
    panel.source.sha256,
    panel.mapping?.sha256,
  ]);
  useEffect(() => {
    if (stale) { hub.invalidate(); onObserved(); }
  }, [stale, hub, onObserved]);
  if (!visited) return null;
  if (stale)
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2.5 p-4 text-center">
        <p className="m-0 max-w-xs text-ui-caption leading-relaxed text-muted">{t("science.staleHint")}</p>
        <AstryxButton
          size="sm"
          variant="secondary"
          label={t("science.stale") + " · " + t("science.reload")}
          onClick={() => {
            for (const u of [url, densityUrl, mappingUrl]) if (u) seen.delete(panel.id + u);
            setReload((n) => n + 1);
          }}
        />
      </div>
    );
  return (
    <ViewerHost
      key={url + reload}
      observe={observe}
      anchorSha256={tableHash && panel.tableSha256 === tableHash ? panel.anchorSha256 : undefined}
      kind={panel.viewerId.slice(8) as ScienceKind}
      filename={panel.source.path.split("/").pop()!}
      url={url}
      densityUrl={densityUrl}
      mappingUrl={mappingUrl}
      cameraKey={cameraStorageKey(cwd, board, panel)}
      column={panel.column}
      hub={hub}
      id={panel.id}
    />
  );
}

