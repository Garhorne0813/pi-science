import { useEffect, useRef, useState } from "react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { useTranslation } from "react-i18next";
import { mountMsa, bindReference } from "seqloom/host";
import { BREAKPOINT_STUDIO_PX } from "seqloom/viewer";
import WorkerFactory from "seqloom/worker/entry?worker";
import { readBytes, SizeLimit } from "./data";
import { trace } from "./trace";
import type { ViewerProps } from "./ViewerHost";
import { NEIGHBOR_RADIUS, type SiteCopy } from "./hub";

const NAMES_WIDTH = 120;
const NO_CHROME = { sidebar: false, inspector: false } as const;
type Panel = ReturnType<typeof mountMsa>;
type Site = {
  row?: string;
  column?: number;
  residue?: number;
  rowResidue?: number;
  refResidue?: number;
  copies?: SiteCopy[];
  symbol?: string;
  consensus?: string;
  conservation?: number;
  coverage?: number;
  entropy?: number;
};

function readSite(controller: Panel["controller"]): Site | null {
  const snap = controller.inspectSelection(1);
  if (!snap) return null;
  const site: Site = {};
  if (snap.rowName) site.row = snap.rowName;
  const column = snap.column;
  if (column != null) site.column = column;
  const rowResidue = snap.residuePosition ?? null;
  if (rowResidue != null) site.rowResidue = rowResidue;
  let refResidue: number | undefined;
  if (column != null && controller.model) {
    const mapped = controller.model.resolveColumnToResidue(controller.referenceRow, column);
    if (mapped.status === "mapped") refResidue = mapped.value;
  }
  if (refResidue != null) site.refResidue = refResidue;
  const residue = rowResidue ?? refResidue;
  if (residue != null) site.residue = residue;
  if (snap.symbol) site.symbol = snap.symbol;
  const stats = snap.columnStats;
  if (stats) {
    if (stats.consensus) site.consensus = stats.consensus;
    site.conservation = Math.round(stats.conservation * 100);
    site.coverage = Math.round(stats.nonGapCoverage * 100);
    if (stats.entropy != null) site.entropy = Math.round(stats.entropy * 10) / 10;
  }
  return Object.keys(site).length ? site : null;
}

const REASON_BY_CODE: Record<string, string> = {
  gap: "science.reason.referenceGap",
  stop: "science.reason.referenceStop",
  "insertion-only": "science.reason.insertionOnly",
  "filtered-out": "science.reason.filteredOut",
  "out-of-range": "science.reason.outOfRange",
  "invalid-position": "science.reason.invalidPosition",
  "anchor-space": "science.reason.anchorMismatch",
  "source-or-reference-changed": "science.reason.sourceChanged",
};
function msaReason(status: string, reasons?: string[]) {
  if (status === "stale") return { key: "science.reason.sourceChanged" };
  for (const code of reasons ?? []) if (REASON_BY_CODE[code]) return { key: REASON_BY_CODE[code]! };
  if (status === "ambiguous") return { key: "science.reason.ambiguousMapping" };
  return undefined;
}

export function MsaView({ filename, url, text, hub, id, observe }: ViewerProps) {
  const host = useRef<HTMLDivElement>(null);
  const { t, i18n } = useTranslation();
  const [large, setLarge] = useState(false);
  const [failed, setFailed] = useState(false);
  const [studio, setStudio] = useState<boolean>();
  const [site, setSite] = useState<Site | null>(null);
  const [drawer, setDrawer] = useState(false);
  const snapshot = useRef<ReturnType<Panel["snapshot"]> | undefined>(undefined);
  const input = useRef<unknown[] | undefined>(undefined);
  useEffect(() => {
    const el = host.current!;
    const measure = () => setStudio(el.clientWidth >= BREAKPOINT_STUDIO_PX);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (studio === undefined) return;
    const current = [filename, url, text, hub, id, observe, i18n.language];
    const carried = input.current?.every((value, index) => value === current[index]) ?? false;
    input.current = current;
    const restore = carried ? snapshot.current : undefined;
    snapshot.current = undefined;
    const controller = new AbortController();
    const theme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    const ext = filename.split(".").pop()?.toLowerCase();
    const format =
      ext === "a3m"
        ? "a3m"
        : ext && ["afa", "fa", "faa", "fasta", "fna"].includes(ext)
          ? "fasta"
          : "auto";
    setFailed(false);
    setLarge(false);
    setSite(null);
    const panel = mountMsa(host.current!, {
      format,
      source:
        text != null
          ? new TextEncoder().encode(text)
          : async (signal) => {
              try {
                return await readBytes(url!, signal, "msa", observe);
              } catch (error) {
                if (!signal.aborted && error instanceof SizeLimit) setLarge(true);
                throw error;
              }
            },
      signal: controller.signal,
      theme: theme(),
      locale: i18n.language.startsWith("zh") ? "zh" : "en",
      worker: () => new WorkerFactory(),
      presentation: "auto",
      ephemeralState: restore,
      features: studio ? undefined : NO_CHROME,
    });
    if (!restore) panel.names.resize(NAMES_WIDTH);
    if (import.meta.env.DEV)
      (host.current as HTMLDivElement & { __seqloomPanel?: unknown }).__seqloomPanel = panel;
    const observer = new MutationObserver(
      () => void panel.dispatch({ type: "setTheme", theme: theme() }),
    );
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const updateSite = () => {
      const next = readSite(panel.controller);
      if (next && next.refResidue != null && hub) next.copies = hub.sites(next.refResidue);
      setSite(next);
    };
    const offSites = hub?.subscribeSites(updateSite);
    const off = panel.subscribe((event) => {
      if (event.type === "selection.changed" || event.type === "model.ready") updateSite();
      else if (
        event.type === "view.changed" &&
        ["filter", "reference", "selection", "selection.clear", "state.restore"].includes(event.reason)
      )
        updateSite();
    });
    let binding: ReturnType<typeof bindReference> | undefined;
    let ready = false;
    void panel.ready
      .then((model) => {
        ready = true;
        if (controller.signal.aborted) return;
        updateSite();
        if (!hub || !id) return;
        const anchorSha256 = model.getRowSequenceIdentity(0).sha256;
        hub.describeAnchor(id, anchorSha256);
        // SeqLoom synchronously reports both local picks and incoming mappings.
        let receiving = false;
        binding = bindReference(
          panel.controller,
          { sourceSha256: model.source.sha256!, anchorSha256, rowId: model.rows[0]!.id },
          {
            emitAnchorSelection: (event) => {
              const emitted =
                event.intent === "select" ? { ...event, intent: "focus" as const } : event;
              trace({ tool: "msa", kind: "emit", id, intent: emitted.intent, keys: [...emitted.keys] });
              hub.emit(id, emitted);
            },
            subscribeMappedSelection: (receive) =>
              hub.bind(
                id,
                (event) => {
                  receiving = true;
                  let result: unknown;
                  try {
                    result = receive(event);
                  } finally {
                    receiving = false;
                  }
                  const c = panel.controller;
                  const col = c.selection?.kind === "column" ? c.selection.column : null;
                  const vc = col != null && c.projection ? c.projection.colToVisible[col] : undefined;
                  const vp = c.viewport;
                  const selectedVisible =
                    vc != null && vc >= 0 && vp
                      ? vp.colToVirtualX(vc) + vp.cellWidth > vp.scrollX &&
                        vp.colToVirtualX(vc) < vp.scrollX + vp.viewportWidth
                      : false;
                  trace({
                    tool: "msa",
                    kind: "receive",
                    id,
                    intent: event.intent,
                    keys: [...event.keys],
                    result,
                    col,
                    selectedVisible,
                    scrollX: Math.round(vp?.scrollX ?? 0),
                  });
                },
                anchorSha256,
              ),
            reportMapping: ({ status, reasons, columns }) => {
              const reason = msaReason(status, reasons);
              trace({ tool: "msa", kind: "report", id, status, reasons, columns, receiving, reason });
              if (status === "unmapped" || status === "ambiguous") {
                if (!receiving) return hub.rejectSource(id, status, reason);
                // A failed target mapping leaves the previous SeqLoom column selected.
                void panel.dispatch({ type: "selection.clear" });
                return hub.report(id, status, reason);
              }
              if (status === "stale") hub.describeAnchor(id);
              hub.report(id, status, reason);
            },
          },
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      off();
      offSites?.();
      if (ready) snapshot.current = panel.snapshot();
      observer.disconnect();
      binding?.dispose();
      if (hub && id) hub.describeAnchor(id);
      controller.abort();
      panel.dispose();
    };
  }, [filename, url, text, hub, id, observe, i18n.language, studio]);
  const authCopies = site?.copies
    ?.map((copy) => copy.chain + ":" + copy.authSeq + copy.insCode)
    .join("/");
  const labelCopies = site?.copies
    ?.filter((copy) => copy.labelSeqId != null)
    .map((copy) => copy.chain + ":" + copy.labelSeqId)
    .join("/");
  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setDrawer(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawer]);
  const line = site
    ? [
        site.refResidue != null
          ? t("science.numbering.shortReference", { residue: site.refResidue })
          : null,
        site.column != null
          ? t("science.numbering.shortColumn", { column: site.column })
          : null,
        site.rowResidue != null && site.rowResidue !== site.refResidue
          ? t("science.numbering.shortRow", { residue: site.rowResidue })
          : null,
        authCopies ? t("science.numbering.authCopies", { copies: authCopies }) : null,
        labelCopies ? t("science.numbering.labelCopies", { copies: labelCopies }) : null,
        site.symbol,
      ]
        .filter((part): part is string => !!part)
        .join(" · ")
    : "";
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {failed && (
        <p role="alert" className="m-2 rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">
          {t(large ? "science.large" : "science.failed")}
        </p>
      )}
      <div ref={host} className="min-h-0 flex-1 overflow-hidden" />
      {line && (
        <div className="flex min-h-7 shrink-0 items-center gap-2 border-t border-border px-2 text-ui-caption text-muted">
          <span className="min-w-0 flex-1 leading-snug break-words">{line}</span>
          <AstryxButton
            size="sm"
            variant="secondary"
            label={t("science.details")}
            aria-expanded={drawer}
            onClick={() => setDrawer((value) => !value)}
          />
        </div>
      )}
      {drawer && site && (
        <aside
          aria-label={t("science.siteDetails")}
          className="absolute inset-y-0 right-0 z-10 w-80 max-w-[92%] overflow-auto border-l border-border bg-surface-raised p-2 text-ui-caption shadow-lg"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <strong className="text-ui-label">{t("science.siteDetails")}</strong>
            <AstryxButton
              size="sm"
              variant="secondary"
              label={t("common.close")}
              onClick={() => setDrawer(false)}
            />
          </div>
          <p className="m-0">{line}</p>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-ui-caption">
            <dt className="text-muted">{t("science.numbering.referenceLabel")}</dt>
            <dd className="m-0">{site.refResidue ?? "—"}</dd>
            <dt className="text-muted">{t("science.numbering.columnLabel")}</dt>
            <dd className="m-0">{site.column ?? "—"}</dd>
            {site.rowResidue != null && (
              <>
                <dt className="text-muted">{site.row ?? "—"}</dt>
                <dd className="m-0">{site.rowResidue}</dd>
              </>
            )}
          </dl>
          <div className="mt-2 text-ui-caption">
            <strong>{t("science.numbering.copiesHeading")}</strong>
            <div className="text-muted">
              {t("science.numbering.neighborsHeading", { radius: NEIGHBOR_RADIUS })}
            </div>
            {site.copies?.length ? (
              site.copies.map((copy) => (
                <div key={JSON.stringify([copy.panelId, copy.chain, copy.authSeq, copy.insCode])} className="mt-1">
                  <div className="font-medium text-text">
                    {copy.sourceLabel && <span className="block truncate text-muted" title={copy.sourceLabel}>{copy.sourceLabel}</span>}
                    {copy.chain}:{copy.authSeq}
                    {copy.insCode} {copy.residueName ?? ""}
                    {copy.labelSeqId != null && (
                      <span className="ml-1 text-muted">
                        {" "}· {t("science.numbering.labelShort")} {copy.chain}:{copy.labelSeqId}
                      </span>
                    )}
                  </div>
                  {copy.neighbors.length ? (
                    <ul className="mt-0.5 list-none p-0 text-muted">
                      {copy.neighbors.map((n) => (
                        <li key={n.chain + n.authSeq + n.insCode}>
                          {n.chain}:{n.authSeq}
                          {n.insCode} {n.residueName ?? ""} · {n.distance} Å
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="text-muted">{t("science.numbering.noNeighbors")}</div>
                  )}
                </div>
              ))
            ) : (
              <div className="text-muted">{t("science.numbering.noCopies")}</div>
            )}
          </div>
          <ul className="mt-2 list-none p-0 text-ui-caption text-muted">
            {site.consensus && (
              <li>
                {t("science.consensus")} {site.consensus}
              </li>
            )}
            {site.conservation != null && (
              <li>
                {t("science.conservation")} {site.conservation}%
              </li>
            )}
            {site.coverage != null && (
              <li>
                {t("science.coverage")} {site.coverage}%
              </li>
            )}
            {site.entropy != null && (
              <li>
                {t("science.entropy")} {site.entropy} bits
              </li>
            )}
          </ul>
        </aside>
      )}
    </div>
  );
}
