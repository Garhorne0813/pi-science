import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Code2, Eye, ExternalLink, FileSearch, GitCompare, History, Loader2, LocateFixed, Pencil, X } from "lucide-react";
import { DropdownMenu, DropdownMenuGroup, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { useTranslation } from "react-i18next";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import type { FilePreviewInspector as FilePreviewInspectorT, FileRoot } from "../../types/thread";
import { previewKindForName, type PreviewKind } from "@/lib/artifacts";
import { codeViewLanguage } from "@/lib/artifacts/highlight-policy";
import {
  base64ToBytes,
  openArtifactExternally,
  previewUrl,
  probeLargeFile,
  readArtifact,
  writeArtifact,
  type LargeFilePointer,
} from "@/lib/files";
import { parseTableFile } from "@/lib/shared";
import { formatNumber } from "@/i18n/format";
import { CodeViewer } from "@/components/code-viewer/CodeViewer";
import { MarkdownViewer } from "@/components/markdown-viewer/MarkdownViewer";
import { CitationNumberingProvider } from "@/components/markdown-viewer/CitationNumbering";
import { numberCitations } from "@/lib/citations/numbering";
import { Icon, IconButton } from "@/components/ui/Icon";
import { WorkspaceImagePreview } from "./WorkspaceImagePreview";
import { PreviewZoomControls, PreviewZoomItems, clampPreviewScale } from "./PreviewZoomControls";
import { ProvenancePanel } from "./ProvenancePanel";
import { ArtifactDiffPanel } from "./ArtifactDiffPanel";
import { getLoadedTablePreview, LazyTablePreview, preloadTablePreview } from "./table-preview-loader";
const TableChart = lazy(() => import("./TableChart").then((module) => ({ default: module.TableChart })));
import { canChart } from "@/lib/shared";
const DocxView = lazy(() => import("./OfficePreview").then((module) => ({ default: module.DocxView })));
const PptxView = lazy(() => import("./OfficePreview").then((module) => ({ default: module.PptxView })));
const XlsxView = lazy(() => import("./OfficePreview").then((module) => ({ default: module.XlsxView })));
const MoleculeView = lazy(() => import("./MoleculeView").then((module) => ({ default: module.MoleculeView })));
const MeshView = lazy(() => import("./MeshView").then((module) => ({ default: module.MeshView })));
const GenomeView = lazy(() => import("./GenomeView").then((module) => ({ default: module.GenomeView })));
const FitsView = lazy(() => import("./FitsView").then((module) => ({ default: module.FitsView })));
const DosView = lazy(() => import("./DosView").then((module) => ({ default: module.DosView })));
const BandView = lazy(() => import("./BandView").then((module) => ({ default: module.BandView })));
const QCodeView = lazy(() => import("./QCodeView").then((module) => ({ default: module.QCodeView })));
const AnomalyMapView = lazy(() => import("./AnomalyMapView").then((module) => ({ default: module.AnomalyMapView })));
const PhaseView = lazy(() => import("./PhaseView").then((module) => ({ default: module.PhaseView })));
import { cn, useScrollMemory } from "@/lib/ui";
import { previewPolicy } from "@/lib/artifacts/preview-policy";
import { isSelectAllShortcut, selectAllWithin } from "@/lib/ui/select-all-within";
import { revealWorkspaceFile } from "@/lib/files";
import { useInspectorEdit } from "@/lib/ui/use-inspector-edit";
import { FileToolbar, PreviewDownloadItem, PreviewMoreMenu } from "./PreviewFrame";

/** Keep the Markdown DOM bounded. Full text is fetched only when requested. */
const MARKDOWN_PREVIEW_BYTES = 2 * 1024 * 1024;
const MARKDOWN_PREVIEW_SIZE_LABEL = "2 MB";

/**
 * Right-pane preview for any workspace file. Strategy (no format conversion):
 * pdf / image / html — served from the local file server (http://127.0.0.1)
 * and rendered by the webview's NATIVE viewers via <iframe>/<img>;
 * csv/tsv — parsed to a table; docx/xlsx/pptx — local JS renderers fed raw
 * bytes; everything else — code/text.
 */
export function FilePreviewInspector({
  data,
  tabId,
  onClose,
  leadingControls,
  controls,
  cwd,
  showTitle = true,
  showClose = true,
  showOpenExternally = true,
  compactHeader = false,
  focused = false,
}: {
  data: FilePreviewInspectorT;
  tabId?: string;
  onClose: () => void;
  /** Header controls rendered before edit/save actions. */
  leadingControls?: React.ReactNode;
  /** Pane-level header buttons (e.g. maximize), rendered before Close. */
  controls?: React.ReactNode;
  cwd: string;
  /** The outer multi-file tab strip already shows the filename. */
  showTitle?: boolean;
  /** Multi-file tabs provide their own close control. */
  showClose?: boolean;
  /** Multi-file tabs keep the content header focused on preview actions. */
  showOpenExternally?: boolean;
  compactHeader?: boolean;
  focused?: boolean;
}) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      if (container.clientWidth) setWidth(container.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  const narrow = width > 0 && width < 420;
  const wide = width >= 720;
  const mobile = useMediaQuery("(max-width: 767px)", false);
  const fileKind = previewKindForName(data.filename);
  const kind = mobile && fileKind === "table" ? "text" : fileKind;
  const mobileFallback = mobile && (/\.(ipynb|h5|h5ad|he5|hdf5?|nc|nc4|netcdf|parquet)$/i.test(data.filename) || !["text", "markdown", "image", "pdf"].includes(kind));
  const policy = previewPolicy(kind);
  const needsUrl = !mobileFallback && policy.load.includes("url");
  const needsText = !mobileFallback && policy.load.includes("text");
  const needsBytes = !mobileFallback && policy.load.includes("bytes");

  const [binaryFallback, setBinaryFallback] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(data.content ?? null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"preview" | "code">(policy.defaultTab);
  const [textScale, setTextScale] = useState(1);
  const supportsTextScale = kind === "text" || kind === "markdown" || (policy.supportsCode && tab === "code");
  const [showHistory, setShowHistory] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [fullTextLoading, setFullTextLoading] = useState(false);
  const [fullTextError, setFullTextError] = useState<string | null>(null);
  const fullTextLoadPathRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setBinaryFallback(false);
    setLoading(true);
    // Reset per-file state up front: the same inspector instance is reused when
    // the user opens a different file, and the async loads below only fill in
    // what the NEW file needs — without this, the previous file's text/url/bytes
    // would linger and bleed into the new preview.
    setTextScale(1);
    setText(data.content ?? null);
    setTextTruncated(false);
    setUrl(null);
    setBytes(null);
    setEditing(false);
    editPathRef.current = null;
    setDraft(null);
    setSaveError(null);
    setSaveNotice(null);
    setFullTextLoading(false);
    setFullTextError(null);
    fullTextLoadPathRef.current = null;
    (async () => {
      try {
        if (needsUrl) {
          const u = previewUrl(data.path, data.root, cwd, data.sha256);
          if (cancelled) return;
          setUrl(u);
          // Browser dev has no local server; html can still preview inline content.
          if (!u && kind !== "html") {
            setError(t("filePreview.fileUnavailable"));
          }
        }
        if (needsText && data.content === undefined) {
          const tablePreload = kind === "table" ? preloadTablePreview().catch(() => null) : null;
          const [f] = await Promise.all([
            readArtifact(
              data.path,
              data.root,
              cwd,
              kind === "markdown" ? MARKDOWN_PREVIEW_BYTES : undefined,
              data.sha256,
            ),
            tablePreload,
          ]);
          if (cancelled) return;
          if (f && f.encoding === "utf8") {
            setText(f.data);
            setTextTruncated(Boolean(f.truncated));
          }
          else if (f && mobile) setBinaryFallback(true);
          else if (f) setError(t("filePreview.binaryTextUnsupported"));
          else setError(t("filePreview.fileUnavailable"));
        }
        if (needsBytes) {
          const f = await readArtifact(data.path, data.root, cwd, undefined, data.sha256);
          if (cancelled) return;
          if (f && f.encoding === "base64") setBytes(base64ToBytes(f.data));
          else setError(t("filePreview.fileUnavailable"));
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `t` intentionally excluded: this effect loads a file, not a UI label; a
    // locale switch mid-load shouldn't re-trigger a network/disk read to refresh
    // an error string.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, data.path, data.content, data.root, data.sha256, kind, needsUrl, needsText, needsBytes, mobile]);

  const loadFullText = async () => {
    if (!textTruncated || fullTextLoading) return;
    const targetPath = data.path;
    fullTextLoadPathRef.current = targetPath;
    setFullTextLoading(true);
    setFullTextError(null);
    try {
      const f = await readArtifact(targetPath, data.root, cwd, undefined, data.sha256);
      if (fullTextLoadPathRef.current !== targetPath) return;
      if (f && f.encoding === "utf8") {
        setText(f.data);
        setTextTruncated(false);
      } else if (f) {
        setFullTextError(t("filePreview.binaryTextUnsupported"));
      } else {
        setFullTextError(t("filePreview.fileUnavailable"));
      }
    } catch (cause) {
      if (fullTextLoadPathRef.current === targetPath) {
        setFullTextError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (fullTextLoadPathRef.current === targetPath) {
        fullTextLoadPathRef.current = null;
        setFullTextLoading(false);
      }
    }
  };

  const canToggle = !mobileFallback && policy.supportsCode;

  // Editable text files: plain code/text, markdown, csv and html (html stays
  // read-only in its browser preview tab — editing happens on the code tab).
  const editable = !mobile && (kind === "text" || kind === "markdown" || kind === "table" || kind === "html")
    && !loading
    && !error
    && !textTruncated
    && text !== null
    && !data.sha256;
  const canSave = editing && draft !== null;

  // The inspector instance is reused across files (the same component stays
  // mounted while data.path changes), so the edit session must be scoped to
  // the path that was open when editing started. A save that resolves after
  // the user opened a different file must not write or apply state to the new
  // file.
  const editPathRef = useRef<string | null>(null);

  const startEdit = () => {
    if (text === null) return;
    editPathRef.current = data.path;
    setDraft(text);
    setSaveError(null);
    setSaveNotice(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    editPathRef.current = null;
    setEditing(false);
    setDraft(null);
    setSaveError(null);
    setSaveNotice(null);
  };

  const writeEdit = async () => {
    if (draft === null) return false;
    const targetPath = editPathRef.current;
    if (!targetPath) return false;
    setSaveError(null);
    setSaveNotice(null);
    try {
      await writeArtifact(targetPath, data.root, cwd, draft);
      // The save may have resolved after the user switched to another file in
      // the same inspector instance — only apply the result when the path is
      // still the one being edited.
      if (editPathRef.current !== targetPath) return false;
      setText(draft);
      setEditing(false);
      editPathRef.current = null;
      setDraft(null);
      setSaveNotice(t("filePreview.saved"));
      window.setTimeout(() => setSaveNotice(null), 2000);
      return true;
    } catch (cause) {
      if (editPathRef.current !== targetPath) return false;
      setSaveError(cause instanceof Error ? t("filePreview.saveFailed", { message: cause.message }) : String(cause));
      return false;
    }
  };
  const { saving, save: saveEdit } = useInspectorEdit(tabId, canSave && draft !== text, canSave, writeEdit);

  // Where the user was in this file, restored when they come back to it —
  // history browsing keeps its own offset so the two don't clobber each other.
  const scrollRef = useRef<HTMLDivElement>(null);
  const onScroll = useScrollMemory(
    scrollRef,
    showHistory ? `history:${data.path}` : `file:${data.path}:${data.sha256 ?? "current"}`,
    showHistory || !loading,
  );

  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || !supportsTextScale || editing || showHistory || showDiff) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      setTextScale((scale) => clampPreviewScale(scale * Math.exp(-event.deltaY * 0.002)));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [scrollRef, supportsTextScale, editing, showHistory, showDiff]);

  const browsing = !editing && !showHistory && !showDiff;
  const readingDocument = browsing && (
    (kind === "markdown" && tab === "preview") || (kind === "text" && !data.language)
  );
  const canCompare = Boolean(data.artifactId && (data.version ?? 0) > 1);
  const canOpen = showOpenExternally && kind !== "html" && !data.sha256;
  const canReveal = data.root === "workspace";
  const canDownload = canReveal && !data.sha256;
  const version = data.sha256 ? (data.version ? `v${data.version}` : data.sha256.slice(0, 8)) : undefined;
  const versionLabel = version ? t(data.versionSource === "latest" ? "filePreview.latestPublishedVersion" : "filePreview.publishedVersion", { version }) : undefined;
  const viewLabel = (view: "preview" | "code") => t(view === "preview" ? "filePreview.tabs.preview" : "filePreview.tabs.code");

  return (
    <div ref={containerRef} className="flex h-full min-w-0 flex-col">
      <FileToolbar className={!compactHeader ? "min-h-12" : undefined}>
        {showTitle && <span className="min-w-0 truncate text-sm font-medium text-text">{data.filename}</span>}
        {!compactHeader && versionLabel && <span className="min-w-0 truncate text-ui-caption text-muted">{versionLabel}</span>}
        {browsing && canToggle && (narrow ? (
          <DropdownMenu menuWidth={144} renderTrigger={(props) => (
            <button {...props} className="preview-action preview-touch-control px-2" type="button">
              <Icon icon={tab === "preview" ? Eye : Code2} /><span>{viewLabel(tab)}</span><Icon icon={ChevronDown} size={12} />
            </button>
          )}>
            {(["preview", "code"] as const).map((view) => (
              <DropdownMenuItem key={view} label={viewLabel(view)} aria-current={tab === view || undefined}
                endContent={tab === view && <Icon icon={Check} />} onClick={() => setTab(view)} />
            ))}
          </DropdownMenu>
        ) : (
          <div className="flex shrink-0 items-center rounded-input bg-surface-2 p-0.5">
            <ToggleBtn active={tab === "preview"} onClick={() => setTab("preview")}>{viewLabel("preview")}</ToggleBtn>
            <ToggleBtn active={tab === "code"} onClick={() => setTab("code")}>{viewLabel("code")}</ToggleBtn>
          </div>
        ))}
        {(showHistory || showDiff) && (
          <button type="button" className="preview-action min-w-0 px-2"
            onClick={() => { setShowHistory(false); setShowDiff(false); }}>
            <Icon icon={showHistory ? History : GitCompare} className="shrink-0" />
            <span className="truncate">{t(showHistory ? "filePreview.versionHistory" : "diff.comparePrevious")}</span>
            <span className="shrink-0 text-accent">{t("inspector.backToPreview")}</span>
          </button>
        )}
        <div className="min-w-0 flex-1" />
        {saveNotice && !narrow && <span role="status" className="truncate text-xs text-ok-text">{saveNotice}</span>}
        {browsing && supportsTextScale && !narrow && <PreviewZoomControls scale={textScale} onChange={setTextScale} wide={wide} />}
        {leadingControls}
        {editing ? (
          <>
            <button type="button" className="preview-action preview-touch-control gap-1 bg-accent-fill px-2 text-accent-fg hover:bg-accent-fill disabled:opacity-50"
              onClick={() => void saveEdit()} disabled={!canSave || saving}>
              <Icon icon={saving ? Loader2 : Check} size={14} className={saving ? "animate-spin" : undefined} />
              {t("filePreview.save")}
            </button>
            <button type="button" className="preview-action preview-touch-control px-2" onClick={cancelEdit} disabled={saving}>
              {t("filePreview.cancel")}
            </button>
          </>
        ) : (
          <>
            {editable && browsing && (wide ? (
              <button type="button" className="preview-action px-2" onClick={startEdit}>
                <Icon icon={Pencil} />{t("filePreview.edit")}
              </button>
            ) : <IconButton icon={Pencil} label={t("filePreview.edit")} size="standard" className="preview-touch-control" onClick={startEdit} />)}
            <PreviewMoreMenu header={data.artifact ? <p className="px-2 py-1 text-ui-caption text-muted">{data.artifact}</p> : undefined}>
              {(canReveal || canOpen || canDownload) && (
                <DropdownMenuGroup title={t("inspector.fileActions")}>
                  {canReveal && <DropdownMenuItem icon={<Icon icon={LocateFixed} />} label={t("files.revealInTree")}
                    onClick={() => revealWorkspaceFile(cwd, data.path)} />}
                  {canOpen && <DropdownMenuItem icon={<Icon icon={ExternalLink} />} label={t("filePreview.openExternally")}
                    onClick={() => void openArtifactExternally(data.path, data.root, cwd)} />}
                  {canDownload && <PreviewDownloadItem cwd={cwd} path={data.path} filename={data.filename} />}
                </DropdownMenuGroup>
              )}
              <DropdownMenuGroup title={compactHeader && versionLabel ? versionLabel : t("inspector.versionActions")}>
                <DropdownMenuItem icon={<Icon icon={History} />} label={t("filePreview.versionHistory")} aria-current={showHistory || undefined}
                  onClick={() => { setShowDiff(false); setShowHistory(true); }} />
                {canCompare && <DropdownMenuItem icon={<Icon icon={GitCompare} />} label={t("diff.comparePrevious")} aria-current={showDiff || undefined}
                  onClick={() => { setShowHistory(false); setShowDiff(true); }} />}
              </DropdownMenuGroup>
              {browsing && narrow && supportsTextScale && (
                <DropdownMenuGroup title={t("inspector.zoomLevel", { percent: `${Math.round(textScale * 100)}%` })}>
                  <PreviewZoomItems scale={textScale} onChange={setTextScale} />
                </DropdownMenuGroup>
              )}
            </PreviewMoreMenu>
          </>
        )}
        {controls}
        {showClose && <IconButton icon={X} label={t("common.close")} size="standard" onClick={onClose} />}
      </FileToolbar>
      {focused && (kind === "pdf" || (kind === "html" && tab === "preview")) && <p role="note" className="shrink-0 border-b border-border bg-surface-2 px-3 py-1.5 text-ui-caption text-muted">{t(kind === "html" ? "filePreview.frameFocusHint" : "filePreview.pdfFocusHint")}</p>}

      <div data-preview-viewport ref={scrollRef} onScroll={onScroll} className={cn("min-h-0 flex-1 overflow-auto", readingDocument ? "bg-bg" : "bg-surface")}>
        <div className="h-full min-h-full">
        {showHistory && <ProvenancePanel path={data.path} language={data.language} cwd={cwd} />}
        {showDiff && data.artifactId && (
          <ArtifactDiffPanel cwd={cwd} artifactId={data.artifactId} toVersion={data.version ?? 0} root={data.root} path={data.path} />
        )}
        {!showHistory && !showDiff && editing && draft !== null && (
          <div className="flex h-full flex-col">
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              spellCheck={false}
              readOnly={saving}
              className="min-h-0 flex-1 resize-none bg-surface p-4 font-mono text-[12.5px] leading-[1.55] text-text outline-none"
              aria-label={`Edit ${data.filename}`}
            />
            {saveError && <div role="alert" className="border-t border-border px-4 py-2 text-xs text-error-text">{saveError}</div>}
          </div>
        )}
        {!showHistory && !showDiff && !editing && loading && (
          <div className="flex items-center gap-2 p-4 text-sm text-muted">
            <Loader2 size={15} className="animate-spin" /> {t("filePreview.loading")}
          </div>
        )}
        {!showHistory && !showDiff && !editing && !loading && error && (
          <PreviewError
            error={error}
            filename={data.filename}
            path={data.sha256 ? undefined : data.path}
            root={data.root}
            cwd={cwd}
            onOpenExternally={kind === "html" || data.sha256 ? undefined : () => void openArtifactExternally(data.path, data.root, cwd)}
          />
        )}
        {!showHistory && !showDiff && !editing && !loading && !error && (
          (mobileFallback || binaryFallback) ? <div role="status" className="p-4 text-sm text-muted">{t("filePreview.mobileDesktopOnly", { defaultValue: "Preview is available on desktop. You can download this file or ask the agent to analyze it." })}</div> : <Suspense fallback={<Note text={t("filePreview.loading")} />}>
            <Body
              source={data}
              textScale={textScale}
              kind={kind}
              url={url}
              text={text}
              bytes={bytes}
              textTruncated={textTruncated}
              fullTextLoading={fullTextLoading}
              fullTextError={fullTextError}
              onLoadFullText={() => void loadFullText()}
              showCode={tab === "code"}
              cwd={cwd}
            />
          </Suspense>
        )}
        </div>
      </div>
    </div>
  );
}

/** A Markdown document reads with the same numbering as the answer it was
 *  produced from: a body marker resolves through the document's own sources, so
 *  a reader can open the source card from a written report, not only from chat. */
function MarkdownDocument({ text, textScale, cwd, root, path }: { text: string; textScale: number; cwd: string | null | undefined; root: FileRoot | undefined; path: string }) {
  const numbering = useMemo(() => numberCitations(text), [text]);
  return <CitationNumberingProvider numbering={numbering}><MarkdownViewer textScale={textScale} variant="inspector" resourceContext={{ cwd: cwd ?? "", root, documentPath: path }}>{text}</MarkdownViewer></CitationNumberingProvider>;
}

function Body({
  source,
  textScale,
  kind,
  url,
  text,
  bytes,
  textTruncated,
  fullTextLoading,
  fullTextError,
  onLoadFullText,
  showCode,
  cwd,
}: {
  source: FilePreviewInspectorT;
  textScale: number;
  kind: PreviewKind;
  url: string | null;
  text: string | null;
  bytes: ArrayBuffer | null;
  textTruncated: boolean;
  fullTextLoading: boolean;
  fullTextError: string | null;
  onLoadFullText: () => void;
  showCode: boolean;
  cwd: string;
}) {
  const { filename, path, language, root } = source;
  const { t } = useTranslation();
  const codeLanguage = codeViewLanguage(kind, language);
  if (kind === "docx" || kind === "xlsx" || kind === "pptx") {
    // Office views scroll internally (the outer pane never does), so they
    // carry their own scroll memory, keyed apart from the outer container's.
    if (!bytes) return <Note text={t("filePreview.loading")} />;
    if (kind === "docx") return <DocxView bytes={bytes} scrollKey={`office:${path}`} />;
    if (kind === "xlsx") return <XlsxView bytes={bytes} scrollKey={`office:${path}`} />;
    return <PptxView bytes={bytes} scrollKey={`office:${path}`} />;
  }
  if (kind === "mesh") {
    return bytes !== null ? (
      <Suspense fallback={<div className="p-4 text-sm text-muted">{t("filePreview.loading3dViewer")}</div>}>
        <MeshView filename={filename} bytes={bytes} />
      </Suspense>
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "fits") {
    return bytes !== null ? (
      <FitsView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "dos") {
    return bytes !== null ? (
      <DosView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "bands") {
    return bytes !== null ? (
      <BandView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "qcode") {
    return text !== null ? (
      <QCodeView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "anomaly") {
    return text !== null ? (
      <AnomalyMapView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "phase") {
    return text !== null ? (
      <PhaseView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "molecule") {
    if (showCode) {
      return text !== null ? (
        <div>
          <CodeViewer fontSize={12.5 * textScale} code={text} language={codeLanguage} className="w-full rounded-none border-0" />
        </div>
      ) : (
        <Note text={t("filePreview.openInDesktop")} />
      );
    }
    return text !== null ? (
      <MoleculeView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "genome") {
    if (showCode) {
      return text !== null ? (
        <div>
          <CodeViewer fontSize={12.5 * textScale} code={text} language={codeLanguage} className="w-full rounded-none border-0" />
        </div>
      ) : (
        <Note text={t("filePreview.openInDesktop")} />
      );
    }
    return text !== null ? (
      <GenomeView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "markdown") {
    if (showCode) {
      return text !== null ? (
        <div className="flex h-full flex-col">
          <MarkdownPreviewNotice
            truncated={textTruncated}
            loading={fullTextLoading}
            error={fullTextError}
            onLoadFullText={onLoadFullText}
          />
          <CodeViewer fontSize={12.5 * textScale} code={text} language="markdown" className="min-h-0 w-full flex-1 rounded-none border-0" />
        </div>
      ) : (
        <Note text={t("filePreview.openInDesktop")} />
      );
    }
    // Inspector documents share the workbench palette and a bounded reading width.
    return text !== null ? (
      <div className="flex h-full min-h-full flex-col">
        <MarkdownPreviewNotice
          truncated={textTruncated}
          loading={fullTextLoading}
          error={fullTextError}
          onLoadFullText={onLoadFullText}
        />
        <div
          className="mx-auto w-full max-w-[760px] flex-1 bg-bg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
          tabIndex={0}
          onKeyDown={(event) => {
            if (!isSelectAllShortcut(event.nativeEvent)) return;
            if (selectAllWithin(event.currentTarget)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          style={{
            paddingInline: "1rem",
            paddingBlock: "1.25rem",
          }}
        >
          <MarkdownDocument text={text} textScale={textScale} cwd={cwd} root={root} path={path} />
        </div>
      </div>
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "html" && showCode) {
    return text !== null ? (
      <div>
        <CodeViewer fontSize={12.5 * textScale} code={text} language="html" className="w-full rounded-none border-0" />
      </div>
    ) : (
      <Note text={t("filePreview.openInDesktop")} />
    );
  }
  if (kind === "html") {
    // Served URL preferred (relative assets resolve); srcdoc as browser fallback.
    // `allow-same-origin` is needed so the iframe shares the parent origin,
    // which lets the browser send a full Referer header (with query string)
    // on subresource requests — the backend extracts cwd from it to locate
    // the correct workspace for relative CSS/JS/image references.
    if (url) {
      return (
        <iframe
          title={t("filePreview.htmlPreview")}
          src={url}
          sandbox="allow-scripts allow-same-origin"
          className="h-full min-h-[480px] w-full bg-[var(--bg)]"
        />
      );
    }
    if (text !== null) {
      return (
        <iframe
          title={t("filePreview.htmlPreview")}
          srcDoc={text}
          sandbox="allow-scripts allow-same-origin"
          className="h-full min-h-[480px] w-full bg-[var(--bg)]"
        />
      );
    }
    return <Note text={t("filePreview.loading")} />;
  }
  if (kind === "pdf") {
    // The webview's native PDF viewer (WKWebView / WebView2) renders the served URL.
    return url ? (
      <iframe title={t("filePreview.pdfPreview")} src={url} className="h-full min-h-[480px] w-full" />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "image") {
    return url ? (
      <WorkspaceImagePreview key={url} url={url} source={source} cwd={cwd} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "video") {
    // The local file server answers Range requests, so the native <video>
    // element streams and seeks straight from http://127.0.0.1.
    return url ? (
      <div className="flex justify-center p-4">
        <video
          src={url}
          controls
          className="max-h-[80vh] max-w-full rounded-sm border border-border bg-black"
        />
      </div>
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  if (kind === "table") {
    return text !== null ? (
      <TableView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.loading")} />
    );
  }
  return text !== null ? (
    <div>
      <CodeViewer fontSize={12.5 * textScale} code={text} language={codeLanguage} className="w-full rounded-none border-0 bg-transparent" />
    </div>
  ) : (
    <Note text={t("filePreview.loading")} />
  );
}

function Note({ text }: { text: string }) {
  return <div className="p-4 text-sm text-muted">{text}</div>;
}

function MarkdownPreviewNotice({
  truncated,
  loading,
  error,
  onLoadFullText,
}: {
  truncated: boolean;
  loading: boolean;
  error: string | null;
  onLoadFullText: () => void;
}) {
  const { t } = useTranslation();
  if (!truncated && !error) return null;
  return (
    <div
      role={error ? "alert" : "status"}
      className="mx-auto mb-2 flex max-w-[760px] flex-wrap items-center gap-2 rounded-input border border-accent/25 bg-accent/5 px-3 py-2 text-xs text-muted"
    >
      <span>{error ?? t("filePreview.markdownPreviewTruncated", { size: MARKDOWN_PREVIEW_SIZE_LABEL })}</span>
      {truncated && (
        <button
          type="button"
          className="rounded-input border border-border bg-surface px-2 py-1 text-text hover:bg-surface-2 disabled:cursor-wait disabled:opacity-60"
          onClick={onLoadFullText}
          disabled={loading}
        >
          {loading ? t("filePreview.loadingFullMarkdown") : t("filePreview.loadFullMarkdown")}
        </button>
      )}
    </div>
  );
}

/** Tabular file preview with a Table ↔ Chart toggle. The Chart tab appears only
 *  when the data has a numeric column to plot (P1-5 native chart surface). */
function TableView({ filename, text }: { filename: string; text: string }) {
  const { t } = useTranslation();
  const table = useMemo(() => parseTableFile(filename, text), [filename, text]);
  const [view, setView] = useState<"table" | "chart">("table");
  const chartable = canChart(table);
  // Lock the component reference for this TableView instance inside a stable
  // `<Suspense>` tree: preloaded opens render synchronously without hitting
  // React 19's 300ms fallback throttle, while a cold open that started via
  // LazyTablePreview never swaps component types or remounts on parent updates.
  const [TablePreviewComponent] = useState(() => getLoadedTablePreview() ?? LazyTablePreview);
  return (
    <div className="flex h-full flex-col">
      {chartable && (
        <div className="flex items-center gap-1 border-b border-border px-3 py-1.5">
          {/* eslint-disable-next-line i18next/no-literal-string -- "table" is an internal view id, not display text (the visible label is t("filePreview.tableView.table")) */}
          <ToggleBtn active={view === "table"} onClick={() => setView("table")}>
            {t("filePreview.tableView.table")}
          </ToggleBtn>
          {/* eslint-disable-next-line i18next/no-literal-string -- "chart" is an internal view id, not display text (the visible label is t("filePreview.tableView.chart")) */}
          <ToggleBtn active={view === "chart"} onClick={() => setView("chart")}>
            {t("filePreview.tableView.chart")}
          </ToggleBtn>
        </div>
      )}
      <div data-testid="table-preview-scroller" className="min-h-0 flex-1 overflow-auto">
        {view === "chart" && chartable ? (
          <TableChart table={table} />
        ) : (
          <Suspense fallback={null}>
            <TablePreviewComponent table={table} />
          </Suspense>
        )}
      </div>
    </div>
  );
}

/** Preview errors. A "too large" file gets a helpful card — the preview is
 *  capped so a huge file can't lock the app. The user can open it in the OS
 *  app, or **inspect it without loading**: the large-file probe returns a
 *  compact memory pointer (schema / shape / sample / key numbers) by streaming
 *  and sampling, so even a 90 GB file is introspected, never loaded. */
export function PreviewError({
  error,
  filename,
  path,
  root,
  cwd,
  onOpenExternally,
}: {
  error: string;
  filename: string;
  path?: string;
  root?: FileRoot;
  cwd: string;
  onOpenExternally?: () => void;
}) {
  const { t } = useTranslation();
  const tooLarge = /too large/i.test(error);
  const [pointer, setPointer] = useState<LargeFilePointer | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const inspect = async () => {
    if (!path) return;
    setProbing(true);
    setProbeError(null);
    try {
      const result = await probeLargeFile(path, root, cwd);
      if (result) setPointer(result);
      else setProbeError(t("filePreview.inspectFailed"));
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  };

  if (!tooLarge) return <div className="p-4 text-sm text-muted">{error}</div>;
  return (
    <div className="p-4">
      <div className="ui-card-flat rounded-card p-4 text-sm text-muted">
        <div className="mb-1 font-medium text-text">{t("filePreview.tooLargeTitle", { filename })}</div>
        <div className="flex flex-wrap gap-2">
          {path && (
            <button
              className="inline-flex items-center gap-1.5 rounded-input border border-border bg-surface-2 px-2.5 py-1.5 text-[13px] text-text hover:bg-surface disabled:opacity-60"
              onClick={() => void inspect()}
              disabled={probing}
            >
              {probing ? <Loader2 size={13} className="animate-spin" /> : <FileSearch size={13} />}
              <span className="sr-only">{t("filePreview.inspectWithoutLoading")}</span>
            </button>
          )}
          {onOpenExternally && (
            <button
              className="inline-flex items-center gap-1.5 rounded-input border border-border bg-surface-2 px-2.5 py-1.5 text-[13px] text-text hover:bg-surface"
              onClick={onOpenExternally}
            >
              <ExternalLink size={13} /> {t("common.open")}
            </button>
          )}
        </div>
        {probeError && <div className="mt-3 text-[13px] text-error-text">{probeError}</div>}
        {pointer && <LargeFilePointerPanel p={pointer} />}
      </div>
    </div>
  );
}

/** Render the probe's memory pointer as a compact, readable fact sheet. */
function LargeFilePointerPanel({ p }: { p: LargeFilePointer }) {
  const { t } = useTranslation();
  if (p.error) return <div className="mt-3 text-[13px] text-error-text">{p.error}</div>;
  const fmt = (n: number) => formatNumber(n);
  const rows: [string, string][] = [];
  if (p.format) rows.push([t("filePreview.pointer.format"), p.format]);
  if (p.size) rows.push([t("filePreview.pointer.size"), p.size + (p.gzipped ? ` ${t("filePreview.pointer.gzipped")}` : "")]);
  if (p.approx_rows !== undefined) rows.push([t("filePreview.pointer.approxRows"), fmt(p.approx_rows)]);
  const exactRows = p.num_rows ?? p.n_rows ?? p.rows;
  if (exactRows !== undefined) rows.push([t("filePreview.pointer.rows"), fmt(exactRows)]);
  if (p.approx_reads !== undefined) rows.push([t("filePreview.pointer.approxReads"), fmt(p.approx_reads)]);
  if (p.approx_sequences !== undefined) rows.push([t("filePreview.pointer.approxSequences"), fmt(p.approx_sequences)]);
  if (p.approx_variants !== undefined) rows.push([t("filePreview.pointer.approxVariants"), fmt(p.approx_variants)]);
  if (p.n_columns !== undefined) rows.push([t("filePreview.pointer.columns"), fmt(p.n_columns)]);
  if (p.read_length)
    rows.push([
      t("filePreview.pointer.readLength"),
      t("filePreview.pointer.readLengthValue", {
        min: p.read_length.min,
        max: p.read_length.max,
        mean: p.read_length.mean,
      }),
    ]);
  if (p.samples?.length) rows.push([t("filePreview.pointer.samples"), p.samples.join(", ")]);

  return (
    <div className="mt-3 rounded-input border border-border bg-surface-2 p-3">
      {p.hint && <div className="mb-2 text-[13px] text-text">{p.hint}</div>}
      {rows.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-[12.5px]">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className="break-all font-mono text-text">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {p.columns && p.columns.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[12px] text-muted">{t("filePreview.pointer.schema")}</div>
          <div className="flex flex-wrap gap-1">
            {p.columns.slice(0, 40).map((c) => (
              <span key={c.name} className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11.5px] text-text">
                {c.name} <span className="text-muted">{c.dtype}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {p.datasets && p.datasets.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[12px] text-muted">{t("filePreview.pointer.datasets")}</div>
          <div className="flex flex-col gap-0.5 font-mono text-[11.5px] text-text">
            {p.datasets.slice(0, 20).map((d) => (
              <span key={d.path}>{d.path} <span className="text-muted">[{d.shape.join("×")}] {d.dtype}</span></span>
            ))}
          </div>
        </div>
      )}
      {p.sample_ids && p.sample_ids.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[12px] text-muted">{t("filePreview.pointer.sampleIds")}</div>
          <div className="font-mono text-[11.5px] text-text">{p.sample_ids.slice(0, 5).join(", ")}</div>
        </div>
      )}
      {p.note && <div className="mt-2 text-[11.5px] italic text-muted">{p.note}</div>}
    </div>
  );
}

function ToggleBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex items-center gap-1 rounded px-2 py-1 text-xs",
        active ? "bg-surface text-text shadow-sm" : "text-muted hover:text-text",
      )}
    >
      {children}
    </button>
  );
}
