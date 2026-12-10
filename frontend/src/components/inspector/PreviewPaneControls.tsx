import type { ReactNode } from "react";
import { FolderTree, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn, useUiStore } from "@/lib/ui";
import { IconButton } from "../ui/Icon";

export function PreviewFileTreeToggle() {
  const { t } = useTranslation();
  const open = useUiStore((state) => state.fileTreeOpen);
  const inspectorOpen = useUiStore((state) => state.inspectorOpen);
  const setOpen = useUiStore((state) => state.setFileTreeOpen);
  const visible = open && inspectorOpen;
  return <IconButton icon={FolderTree} iconSize="sm" label={t(visible ? "files.hideTree" : "files.showTree")} size="standard"
    data-preview-tree-toggle="" className="preview-touch-control" aria-pressed={visible} onClick={() => setOpen(!visible)} />;
}

export function PreviewPaneControls({ embedded = false, inert = false, showFileTreeToggle = false, layoutControl }: {
  embedded?: boolean;
  inert?: boolean;
  showFileTreeToggle?: boolean;
  layoutControl?: ReactNode;
}) {
  const { t } = useTranslation();
  const inspectorOpen = useUiStore((state) => state.inspectorOpen);
  const previewPaneSide = useUiStore((state) => state.previewPaneSide);
  const hasTabs = useUiStore((state) => state.inspectorTabs.length > 0);
  const fileTreeOpen = useUiStore((state) => state.fileTreeOpen);
  const setInspectorVisible = useUiStore((state) => state.setInspectorVisible);
  const visibilityIcon = previewPaneSide === "left"
    ? (inspectorOpen ? PanelLeftClose : PanelLeftOpen)
    : (inspectorOpen ? PanelRightClose : PanelRightOpen);

  return (
    <div inert={inert} aria-hidden={inert || undefined} className={cn(
      "flex shrink-0 items-center gap-1",
      !embedded && "preview-pane-controls fixed right-2 top-0 z-30 border-b border-transparent",
    )}>
      {showFileTreeToggle && <PreviewFileTreeToggle />}
      {embedded && inspectorOpen && hasTabs && layoutControl}
      <IconButton
        icon={visibilityIcon}
        iconSize="sm"
        label={t(inspectorOpen ? "shell.hideInspector" : "shell.showInspector")}
        size="standard"
        className="preview-touch-control"
        data-inspector-restore={!embedded && !inspectorOpen ? "" : undefined}
        aria-pressed={inspectorOpen}
        disabled={!hasTabs && !fileTreeOpen}
        onClick={() => {
          setInspectorVisible(!inspectorOpen);
          if (inspectorOpen) requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-inspector-restore]")?.focus());
        }}
      />
    </div>
  );
}
