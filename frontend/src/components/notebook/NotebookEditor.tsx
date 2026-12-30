import { useEffect, useMemo, useRef, useState } from "react";
import { DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { AlertCircle, BookOpen, ExternalLink, Loader2, LocateFixed, Pencil, Play, Save, Square, X } from "lucide-react";
import type { FileRoot } from "../../types/thread";
import { readArtifact, revealWorkspaceFile, writeArtifact } from "../../lib/files";
import { MarkdownViewer } from "../markdown-viewer/MarkdownViewer";
import { cn } from "../../lib/ui";
import {
  notebookKernel,
  parseNotebookDocument,
  sourceText,
  stableCellId,
  stableNotebookId,
  type NotebookCell,
  type NotebookDocument,
  type NotebookOutput,
} from "../../lib/notebook/notebook-model";
import { notebookRuntime, type CellResult } from "../../lib/notebook";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { openJsonEventStream } from "../../lib/client/event-stream";
import { NotebookCodePreview } from "./NotebookCodePreview";
import { NotebookMimeOutput } from "./NotebookMimeOutput";
import { useInspectorEdit } from "@/lib/ui/use-inspector-edit";
import { FileToolbar, PreviewDownloadItem, PreviewMoreMenu } from "../inspector/PreviewFrame";
import { Icon, IconButton } from "../ui/Icon";
import { StoredOutputs } from "./NotebookOutputs";

interface EditableCell extends NotebookCell {
  id: string;
  code: string;
  running: boolean;
  liveResult: CellResult | null;
}

export function NotebookEditor({
  path,
  tabId,
  root,
  cwd,
  sessionId,
  onClose,
  controls,
  compactHeader = false,
  suspended = false,
}: {
  path: string;
  tabId?: string;
  root?: FileRoot;
  cwd: string;
  sessionId?: string;
  onClose: () => void;
  controls?: React.ReactNode;
  compactHeader?: boolean;
  suspended?: boolean;
}) {
  const { t } = useTranslation();
  const [cells, setCells] = useState<EditableCell[]>([]);
  const [language, setLanguage] = useState<"python" | "r" | "unsupported">("python");
  const [languageLabel, setLanguageLabel] = useState("Python");
  const [loading, setLoading] = useState(true);
  const [document, setDocument] = useState<NotebookDocument | null>(null);
  const [dirty, setDirty] = useState(false);
  const running = useRef(new Set<string>());
  const [openingJupyter, setOpeningJupyter] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notebookId = useMemo(() => stableNotebookId(path), [path]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setCells([]);
    setDocument(null);
    setDirty(false);

    void readArtifact(path, root, cwd)
      .then((file) => {
        if (cancelled) return;
        if (!file || file.encoding !== "utf8") {
          throw new Error("notebook_unavailable");
        }
        const notebook = parseNotebookDocument(file.data);
        setDocument(notebook);
        const kernel = notebookKernel(notebook);
        setLanguage(kernel.language);
        setLanguageLabel(kernel.label);
        setCells(notebook.cells.map((cell, index) => ({
          ...cell,
          id: stableCellId(cell, index, path),
          code: sourceText(cell.source),
          running: false,
          liveResult: null,
        })));
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error && cause.message === "notebook_unavailable" ? t("notebook.fileUnavailable") : cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  // Locale changes do not reload a notebook or replace its cells.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, path, root]);

  const updateCode = (cellId: string, code: string) => {
    setDirty(true);
    setCells((current) => current.map((cell) => (
      cell.id === cellId ? { ...cell, code } : cell
    )));
  };

  const writeNotebook = async () => {
    if (!document || running.current.size) return false;
    setError(null);
    try {
      const next: NotebookDocument = {
        ...document,
        cells: cells.map(({ id, code, running: _running, liveResult, ...cell }) => ({
          ...cell,
          id,
          source: code,
          ...(liveResult ? { outputs: resultOutputs(liveResult) } : {}),
        })),
      };
      await writeArtifact(path, root, cwd, JSON.stringify(next, null, 2) + "\n");
      setDocument(next);
      setDirty(false);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    }
  };
  const canSave = Boolean(document) && !cells.some((cell) => cell.running);
  const { saving, save: saveNotebook } = useInspectorEdit(tabId, dirty, canSave, writeNotebook);

  const runCell = async (cellId: string) => {
    const cell = cells.find((candidate) => candidate.id === cellId);
    if (saving || running.current.has(cellId) || !cell || cell.cell_type !== "code" || !cell.code.trim() || language === "unsupported") return;
    running.current.add(cellId);
    setDirty(true);
    setCells((current) => current.map((candidate) => (
      candidate.id === cellId ? { ...candidate, running: true, liveResult: { ok: true, stdout: "", stderr: "", result: null, error: null } } : candidate
    )));
    try {
      const payload = await notebookRuntime.executeStreaming(notebookId, cwd, language, cell.code, sessionId, { source: "file_notebook", notebookPath: path, cellId }, (event) => {
        if (event.type !== "stream") return;
        setCells((current) => current.map((candidate) => {
          if (candidate.id !== cellId) return candidate;
          const result = candidate.liveResult ?? { ok: true, stdout: "", stderr: "", result: null, error: null };
          return { ...candidate, liveResult: { ...result, [event.stream]: `${result[event.stream] || ""}${event.text}` } };
        }));
      });
      setCells((current) => current.map((candidate) => (
        candidate.id === cellId
          ? { ...candidate, running: false, liveResult: payload }
          : candidate
      )));
    } catch (cause) {
      setCells((current) => current.map((candidate) => (
        candidate.id === cellId
          ? {
              ...candidate,
              running: false,
              liveResult: {
                ok: false,
                stdout: "",
                result: null,
                error: cause instanceof Error ? cause.message : String(cause),
              },
            }
          : candidate
      )));
    } finally {
      running.current.delete(cellId);
    }
  };

  const filename = path.split(/[\\/]/).pop() || path;
  const runnable = language !== "unsupported";
  const interruptKernel = async () => {
    if (language === "unsupported" || interrupting) return;
    setInterrupting(true);
    try { await notebookRuntime.interrupt(notebookId, cwd, language); }
    finally { setInterrupting(false); }
  };
  const requestClose = () => {
    if (!saving && (tabId || !dirty || window.confirm(t("notebook.discardChanges")))) onClose();
  };

  const openInJupyter = async () => {
    const target = window.open("about:blank", "_blank");
    setOpeningJupyter(true); setError(null);
    try {
      const status = await apiRequest<{ env_ready?: boolean }>(`/api/notebooks/jupyter/status?cwd=${encodeURIComponent(cwd)}`);
      if (!status.env_ready) await setupJupyter(cwd);
      const started = await apiRequest<{ url: string }>(`/api/notebooks/jupyter/start?cwd=${encodeURIComponent(cwd)}`, { method: "POST" });
      const url = new URL(started.url);
      url.pathname = `/lab/tree/${path.split("/").map(encodeURIComponent).join("/")}`;
      if (target) target.location.href = url.toString(); else window.open(url.toString(), "_blank", "noopener,noreferrer");
    } catch (cause) {
      target?.close();
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setOpeningJupyter(false); }
  };

  // Keep a dirty draft and its save registration alive while the shell shows
  // the lightweight fallback. The editor and its renderers can resume later.
  if (suspended) return null;

  return (
    <div className="flex h-full flex-col bg-surface">
      <FileToolbar className={compactHeader ? undefined : "min-h-12"}>
        {!compactHeader && (
          <>
            <Icon icon={BookOpen} className="shrink-0 text-accent" />
            <div className="min-w-0 truncate font-medium" title={path}>{filename}</div>
          </>
        )}
        <span className={cn("min-w-0 truncate text-ui-caption", runnable ? "text-muted" : "text-warn-text")}>{languageLabel}</span>
        <div className="min-w-0 flex-1" />
        {dirty && <span className="truncate text-ui-caption text-warn-text">{t("notebook.unsaved")}</span>}
        <button type="button" onClick={() => void saveNotebook()} disabled={!dirty || !canSave || saving}
          className="preview-action preview-touch-control px-2">
          <Icon icon={saving ? Loader2 : Save} className={saving ? "animate-spin" : undefined} />{t("common.save")}
        </button>
        <PreviewMoreMenu>
          <DropdownMenuItem icon={<Icon icon={ExternalLink} />} label={t("inspector.openJupyter")}
            isDisabled={openingJupyter} onClick={() => void openInJupyter()} />
          {root === "workspace" && <DropdownMenuItem icon={<Icon icon={LocateFixed} />} label={t("files.revealInTree")}
            onClick={() => revealWorkspaceFile(cwd, path)} />}
          {root === "workspace" && <PreviewDownloadItem cwd={cwd} path={path} filename={filename} />}
        </PreviewMoreMenu>
        {controls}
        {!compactHeader && <IconButton icon={X} label={t("notebook.close")} onClick={requestClose} />}
      </FileToolbar>

      <div className="min-h-0 flex-1 overflow-y-auto bg-surface">
        {loading && (
          <div className="m-4 flex items-center gap-2 rounded-card border border-border bg-surface-2 p-4 text-sm text-muted">
            <Loader2 size={15} className="animate-spin" /> {t("notebook.loading")}
          </div>
        )}
        {!loading && error && (
          <div role="alert" className="m-4 flex items-start gap-2 rounded-card border border-error/30 bg-error/5 p-4 text-sm text-error-text">
            <AlertCircle size={16} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {!loading && !error && cells.length === 0 && (
          <div className="p-12 text-center text-sm text-muted">
            {t("notebook.empty")}
          </div>
        )}
        {!loading && !error && !runnable && (
          <div role="status" className="m-4 rounded-input border border-warn/30 bg-warn/5 px-3 py-2 text-xs text-warn-text">
            {t("notebook.unsupportedKernel")}
          </div>
        )}
        <div className="w-full bg-surface">
          {cells.map((cell, index) => (
            <NotebookCellView
              key={cell.id}
              cell={cell}
              index={index}
              runnable={runnable}
              language={language === "r" ? "r" : "python"}
              onCodeChange={(code) => updateCode(cell.id, code)}
              onRun={() => void runCell(cell.id)}
              onInterrupt={() => void interruptKernel()}
              interrupting={interrupting}
              saving={saving}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function resultOutputs(result: CellResult): NotebookOutput[] {
  const outputs: NotebookOutput[] = [];
  if (result.stdout) outputs.push({ output_type: "stream", name: "stdout", text: result.stdout });
  if (result.stderr) outputs.push({ output_type: "stream", name: "stderr", text: result.stderr });
  if (result.outputs?.length) {
    outputs.push(...result.outputs);
  } else if (result.result || Object.keys(result.mime || {}).length > 0) {
    outputs.push({
      output_type: "execute_result",
      data: {
        ...(result.result ? { "text/plain": result.result } : {}),
        ...(result.mime || {}),
      },
    });
  }
  if (result.error) outputs.push({ output_type: "error", ename: "ExecutionError", evalue: result.error, traceback: [result.error] });
  return outputs;
}

function setupJupyter(cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let close: () => void = () => {};
    close = openJsonEventStream<{ status: string; text: string }>(`/api/notebooks/jupyter/setup?cwd=${encodeURIComponent(cwd)}`, {
      onMessage: (event) => {
        if (event.status === "done") { close(); resolve(); }
        else if (event.status === "error") { close(); reject(new Error(event.text)); }
      },
      onError: () => { close(); reject(new Error("Jupyter runtime setup failed")); },
    });
  });
}

function NotebookCellView({
  cell,
  index,
  runnable,
  language,
  onCodeChange,
  onRun,
  onInterrupt,
  interrupting,
  saving,
}: {
  cell: EditableCell;
  index: number;
  runnable: boolean;
  language: "python" | "r";
  onCodeChange: (code: string) => void;
  onRun: () => void;
  onInterrupt: () => void;
  interrupting: boolean;
  saving: boolean;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  if (cell.cell_type === "markdown") {
    return (
      <section className="border-b border-faint px-6 py-5 last:border-b-0">
        <MarkdownViewer>{cell.code}</MarkdownViewer>
      </section>
    );
  }
  if (cell.cell_type !== "code") {
    return (
      <section className="border-b border-faint p-4 last:border-b-0">
        <div className="mb-2 text-ui-caption font-medium text-muted">{t("notebook.rawCell", { index: index + 1 })}</div>
        <pre className="whitespace-pre-wrap font-mono text-xs leading-5 text-text">{cell.code}</pre>
      </section>
    );
  }

  return (
    <section className="group/cell border-b border-faint bg-surface px-4 py-4 transition-colors last:border-b-0 hover:bg-[color-mix(in_srgb,var(--surface-2)_24%,var(--surface))]">
      <div className="mb-2 flex min-h-8 items-center gap-2">
        <span className="font-mono text-[11px] tabular-nums text-muted">
          In [{cell.execution_count ?? " "}]
        </span>
        <span className="text-ui-caption text-muted">· code</span>
        <div className="flex-1" />
        {!editing && (
          <button type="button" onClick={() => setEditing(true)} className="flex min-h-8 items-center gap-1.5 rounded-input px-2.5 text-xs text-muted hover:bg-surface-2 hover:text-text">
            <Pencil size={12} /> Edit
          </button>
        )}
        {cell.running ? (
          <button type="button" onClick={onInterrupt} disabled={interrupting} className="flex min-h-8 items-center gap-1.5 rounded-input bg-error px-3 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50">
            {interrupting ? <Loader2 size={12} className="animate-spin" /> : <Square size={11} fill="currentColor" />} {t("common.stop")}
          </button>
        ) : (
          <button
            type="button"
            onClick={onRun}
            disabled={saving || !runnable || !cell.code.trim()}
            aria-label={t("notebook.runCell", { index: index + 1 })}
            className="flex min-h-8 items-center gap-1.5 rounded-input bg-accent px-3 text-xs font-medium text-accent-fg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play size={13} /> {t("common.run")}
          </button>
        )}
      </div>
      {editing ? (
        <textarea
          autoFocus
          value={cell.code}
          readOnly={saving}
          onChange={(event) => onCodeChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              setEditing(false);
              onRun();
            }
            if (event.key === "Escape") setEditing(false);
          }}
          onBlur={() => setEditing(false)}
          aria-label={t("notebook.codeCell", { index: index + 1 })}
          spellCheck={false}
          rows={Math.max(4, Math.min(18, cell.code.split("\n").length + 1))}
          className="block w-full resize-y rounded-lg border border-accent/35 bg-[var(--surface-inset)] px-4 py-3 font-mono text-[12.5px] leading-[1.65] text-text outline-none shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_7%,transparent)]"
        />
      ) : (
        <NotebookCodePreview code={cell.code} language={language} className="rounded-lg border border-faint" />
      )}
      {cell.liveResult ? (
        <LiveResult result={cell.liveResult} />
      ) : (
        <StoredOutputs outputs={cell.outputs || []} />
      )}
    </section>
  );
}

function LiveResult({ result }: { result: CellResult }) {
  const { t } = useTranslation();
  if (!result.stdout && !result.stderr && !result.result && !result.error && !Object.keys(result.mime || {}).length && !result.outputs?.length) return null;
  return (
    <div className="space-y-2 border-t border-faint px-4 py-3 font-mono text-xs leading-5">
      {result.stdout && <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-text">{result.stdout}</pre>}
      {result.stderr && <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-warn">{result.stderr}</pre>}
      {result.outputs?.length ? <StoredOutputs outputs={result.outputs} /> : null}
      {!result.outputs?.length && result.result && Object.keys(result.mime || {}).length === 0 && <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-accent">{result.result}</pre>}
      {result.error && <pre role="alert" className={cn("max-h-64 overflow-auto whitespace-pre-wrap", result.interrupted ? "text-muted" : "text-error")}>{result.error}</pre>}
      {!result.outputs?.length && result.mime && Object.keys(result.mime).length > 0 && <NotebookMimeOutput mime={result.mime} label={t("notebook.outputLabel")} />}
    </div>
  );
}
