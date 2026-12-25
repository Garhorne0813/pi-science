import { lazy, Suspense, useRef } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { IconButton } from "../ui/Icon";
import { FileToolbar } from "./PreviewFrame";

import type { Inspector } from "../../types/thread";
import { FilePreviewInspector } from "./FilePreviewInspector";
import { ArtifactInspector } from "./ArtifactInspector";
import { PdfInspector } from "./PdfInspector";
const NotebookPanel = lazy(() => import("./NotebookPanel").then((module) => ({ default: module.NotebookPanel })));
const NotebookEditor = lazy(() => import("../notebook/NotebookEditor").then((module) => ({ default: module.NotebookEditor })));
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "@/lib/ui";
import { useLightweightPreview } from "./use-lightweight-preview";

const Workbench=lazy(()=>import("./science/Workbench"));

/** Right pane. Renders the correct inspector variant. */
export function InspectorShell({
  inspector,
  tabId,
  onClose,
  leadingControls,
  controls,
  cwd: cwdOverride,
  sessionId,
  compactHeader = false,
  focused = false,
  visible = true,
}: {
  inspector: Inspector;
  tabId?: string;
  onClose: () => void;
  leadingControls?: React.ReactNode;
  controls?: React.ReactNode;
  cwd?: string;
  sessionId?: string;
  compactHeader?: boolean;
  focused?: boolean;
  visible?: boolean;
}) {
  const { t } = useTranslation();
  const lightweight = useLightweightPreview();
  const keepNotebookDraft = useUiStore((state) => {
    const edit = tabId ? state.inspectorEdits[tabId] : undefined;
    return Boolean(edit?.dirty || edit?.saving);
  });
  const runtimeCwd = useRuntimeStore((state) => state.cwd);
  const openingCwd = useRef(cwdOverride || runtimeCwd);
  const cwd = tabId ? openingCwd.current : cwdOverride || runtimeCwd;

  return (
    <div className="h-full bg-surface" data-variant={inspector.variant}>
      {inspector.variant==="workbench"&&<Suspense fallback={null}><Workbench visible={visible} tabId={tabId} data={inspector} controls={controls} quoteSessionId={sessionId}/></Suspense>}
      {inspector.variant === "file" && (
        <FilePreviewInspector
          data={inspector}
          onClose={onClose}
          leadingControls={leadingControls}
          controls={controls}
          cwd={inspector.cwd || cwd}
          showTitle={!compactHeader}
          showClose={!compactHeader}
          tabId={tabId}
          focused={focused}
          compactHeader={compactHeader}
        />
      )}
      <Suspense fallback={null}>
      {(inspector.variant === "notebook-panel" || inspector.variant === "notebook") && lightweight && (
        <div className="flex h-full flex-col">
          <FileToolbar><span className="min-w-0 flex-1 truncate text-sm font-medium">{t("notebook.sessionKernel")}</span>{controls}{!compactHeader && <IconButton icon={X} label={t("common.close")} size="standard" onClick={onClose} />}</FileToolbar>
          <p role="status" className="p-4 text-sm text-muted">{t("notebook.mobileDesktopOnly")}</p>
        </div>
      )}
      {(inspector.variant === "notebook-panel" || inspector.variant === "notebook") && !lightweight && (
        <NotebookPanel
          compactHeader={compactHeader}
          controls={controls}
          onClose={onClose}
          cwd={cwd}
          notebookId={inspector.variant === "notebook" ? inspector.notebookId : undefined}
          sessionId={sessionId}
        />
      )}
      {inspector.variant === "artifact" && (
        <ArtifactInspector compactHeader={compactHeader} data={inspector} onClose={onClose} controls={controls} />
      )}
      {inspector.variant === "pdf" && (
        <PdfInspector focused={focused} compactHeader={compactHeader} data={inspector} onClose={onClose} controls={controls} cwd={cwd} />
      )}
      {inspector.variant === "notebook-file" && lightweight && (
        <FilePreviewInspector data={{ variant: "file", path: inspector.path, filename: inspector.path.split(/[\\/]/).pop() || inspector.path, root: inspector.root }} onClose={onClose} controls={controls} leadingControls={leadingControls} cwd={inspector.cwd || cwd} showTitle={!compactHeader} showClose={!compactHeader} compactHeader={compactHeader} />
      )}
      {inspector.variant === "notebook-file" && (!lightweight || keepNotebookDraft) && (
        <NotebookEditor
          suspended={lightweight}
          compactHeader={compactHeader}
          tabId={tabId}
          path={inspector.path}
          root={inspector.root}
          cwd={inspector.cwd || cwd}
          sessionId={sessionId}
          onClose={onClose}
          controls={controls}
        />
      )}
      </Suspense>
      {!["workbench", "file", "artifact", "pdf", "notebook", "notebook-file", "notebook-panel"].includes(inspector.variant) && (

        <div className="flex items-center justify-center h-full text-muted text-sm">
          Unknown inspector type: {inspector.variant}
        </div>
      )}
    </div>
  );
}
