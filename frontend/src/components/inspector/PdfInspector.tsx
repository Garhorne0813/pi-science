import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PdfInspector as PdfInspectorT } from "../../types/thread";
import { previewUrl } from "@/lib/files";
import { pathLeaf } from "@/lib/workspace";

import { IconButton } from "../ui/Icon";
import { FileToolbar, PreviewDownloadItem, PreviewMoreMenu } from "./PreviewFrame";

export function PdfInspector({
  data,
  onClose,
  controls,
  compactHeader = false,
  focused = false,
  cwd,
}: {
  data: PdfInspectorT;
  onClose: () => void;
  /** Pane-level header buttons (e.g. maximize), rendered before Close. */
  controls?: React.ReactNode;
  compactHeader?: boolean;
  focused?: boolean;
  cwd: string;
}) {
  const { t } = useTranslation();
  const title = data.filename ?? ((data.path ? pathLeaf(data.path) : "") || "PDF");
  const baseUrl = data.url ?? (data.path ? previewUrl(data.path, undefined, cwd) : null);
  const page = data.page;
  const url = baseUrl ? `${baseUrl}${page ? `#page=${page}` : ""}` : null;
  return (
    <div className="flex h-full flex-col">
      {(!compactHeader || controls || (data.path && !data.url)) && (
        <FileToolbar>
          {!compactHeader && <span className="min-w-0 truncate text-sm font-medium text-text">{title}</span>}
          <div className="min-w-0 flex-1" />
          {data.path && !data.url && (
            <PreviewMoreMenu>
              <PreviewDownloadItem cwd={cwd} path={data.path} filename={title} />
            </PreviewMoreMenu>
          )}
          {controls}
          {!compactHeader && <IconButton icon={X} label={t("shell.closeInspector")} onClick={onClose} />}
        </FileToolbar>
      )}
      {focused && <p role="note" className="shrink-0 border-b border-border bg-surface-2 px-3 py-1.5 text-ui-caption text-muted">{t("filePreview.pdfFocusHint")}</p>}

      {url ? (
        <iframe title={title} src={url} className="min-h-0 flex-1 bg-[var(--bg)]" />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted">
          PDF path is unavailable.
        </div>
      )}
    </div>
  );
}
