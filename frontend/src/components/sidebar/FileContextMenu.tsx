import { useEffect, useRef } from "react";
import { DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import {scienceKind} from "@pi-science/contracts/viewers";
import { PanelsTopLeft, Copy, Download, ExternalLink, FilePlus, FolderPlus, Link2, Pencil, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AnchoredDropdownMenu } from "../ui/overlays/AnchoredDropdownMenu";

import type { FileListEntry } from "../../lib/workspace/workspace-files";

export interface ContextPoint { x: number; y: number }

export function FileContextMenu({ entry, onWorkbench, referenced, point, onClose, onToggleReference, onCopy, onCopyAbsolutePath, onDownload, onReveal, onCreateFile, onCreateFolder, onRename, onDelete }: {
  entry: FileListEntry;
  onWorkbench?:()=>void;
  referenced: boolean;
  point: ContextPoint;
  onClose: () => void;
  onToggleReference?: () => void;
  onCopy: (text: string) => void;
  /** Copy the absolute path instead of the workspace-relative one. Omitted by
   *  callers that have no workspace cwd to resolve against. */
  onCopyAbsolutePath?: () => void;
  /** Save the file's bytes under its own name. Files only. */
  onDownload?: () => void;
  /** Open the entry in the OS file manager. Omitted by callers without a cwd. */
  onReveal?: () => void;
  /** Inline-create a file beside this entry. Omitted where creation is unavailable. */
  onCreateFile?: () => void;
  /** Inline-create a folder beside this entry. Omitted where creation is unavailable. */
  onCreateFolder?: () => void;
  /** Inline-rename this entry. Omitted where the row cannot be renamed. */
  onRename?: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const cursorAnchorRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hasCreateActions = Boolean(onCreateFile || onCreateFolder);

  // A cursor-anchored context menu sits at fixed viewport coordinates rather
  // than following a scrolling file row, so external scroll or resize must
  // dismiss it before another row slides underneath the open menu.
  useEffect(() => {
    const handleScroll = (event: Event) => {
      const menuId = cursorAnchorRef.current?.getAttribute("aria-controls");
      const menuEl = menuId ? document.getElementById(menuId) : null;
      const surface = menuEl?.closest("[popover]") ?? menuEl;
      if (event.target instanceof Node && surface?.contains(event.target)) {
        return;
      }
      onCloseRef.current();
    };
    const handleResize = () => onCloseRef.current();
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, []);

  return (
    <>
      <div
        ref={cursorAnchorRef}
        aria-hidden="true"
        className="pointer-events-none fixed h-px w-px"
        style={{ left: point.x, top: point.y }}
      />
      <AnchoredDropdownMenu
        anchorRef={cursorAnchorRef}
        focusMode="container"
        ariaLabel={entry.name}
        placement="below"
        alignment="start"
        menuWidth={200}
        menuMaxHeight={480}
        onClose={() => onClose()}
      >
        {onWorkbench&&!entry.isDir&&(scienceKind(entry.name)||/\.(fasta|fa|faa|fna)$/i.test(entry.name))&&<DropdownMenuItem icon={<PanelsTopLeft size={14}/>} label={t("science.add")} onClick={onWorkbench}/>}
        {onCreateFile && <DropdownMenuItem icon={<FilePlus size={14} />} label={t("files.newFile")} onClick={onCreateFile} />}
        {onCreateFolder && <DropdownMenuItem icon={<FolderPlus size={14} />} label={t("files.newFolder")} onClick={onCreateFolder} />}
        {hasCreateActions && <DropdownMenuDivider />}
        <DropdownMenuItem
          icon={<Link2 size={14} />}
          label={onToggleReference
            ? t(entry.isDir
              ? (referenced ? "files.removeFolderReference" : "files.referenceFolder")
              : (referenced ? "files.removeFileReference" : "files.referenceFile"))
            : t("files.referenceRequiresConversation")}
          isDisabled={!onToggleReference}
          onClick={onToggleReference}
        />
        <DropdownMenuItem icon={<Copy size={14} />} label={t("files.copyPath")} onClick={() => onCopy(entry.path)} />
        {onCopyAbsolutePath && <DropdownMenuItem icon={<Copy size={14} />} label={t("files.copyAbsolutePath")} onClick={onCopyAbsolutePath} />}
        <DropdownMenuItem icon={<Copy size={14} />} label={t("files.copyName")} onClick={() => onCopy(entry.name)} />
        {onDownload && !entry.isDir && <DropdownMenuItem icon={<Download size={14} />} label={t("files.download")} onClick={onDownload} />}
        {onReveal && <DropdownMenuItem icon={<ExternalLink size={14} />} label={t("files.revealInFileManager")} onClick={onReveal} />}
        <DropdownMenuDivider />
        {onRename && <DropdownMenuItem icon={<Pencil size={14} />} label={t("files.rename")} onClick={onRename} />}
        <DropdownMenuItem variant="destructive" icon={<Trash2 size={14} />} label={t("common.delete")} onClick={onDelete} />
      </AnchoredDropdownMenu>
    </>
  );
}
