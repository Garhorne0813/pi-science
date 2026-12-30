import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { pinnedFileInspector } from "../../lib/artifacts";
import { useUiStore } from "../../lib/ui";
import { downloadWorkspaceFile, workspaceFiles } from "../../lib/workspace";
import {
  baseName,
  editErrorFor,
  parentDir,
  planCommit,
  type InlineEditDraft,
} from "../../lib/workspace/inline-file-edit";
import type { FileListEntry } from "../../lib/workspace/workspace-files";
import { useFeedback } from "../feedback/feedback-context";
import { refreshInspectorAfterRename } from "../files/refresh-inspector-after-rename";

export function useFileTreeOperations({
  cwd,
  draftRef,
  updateDraft,
  forgetSubtree,
  refresh,
  closeMenu,
  rememberRootPath,
}: {
  cwd: string;
  draftRef: RefObject<InlineEditDraft | null>;
  updateDraft: (draft: InlineEditDraft | null) => void;
  forgetSubtree: (path: string) => void;
  refresh: () => Promise<void>;
  closeMenu: () => void;
  rememberRootPath: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { confirm, toast } = useFeedback();
  const openInspector = useUiStore((state) => state.openInspector);
  const commitDraft = async () => {
    const current = draftRef.current;
    if (!current || current.saving) return;
    const plan = planCommit(current);
    if (plan.kind === "cancel" || plan.kind === "unchanged") {
      updateDraft(null);
      return;
    }
    if (plan.kind === "invalid") {
      updateDraft({ ...current, error: "invalid" });
      return;
    }
    const { mutation } = plan;
    updateDraft({ ...current, saving: true, error: null });
    try {
      if (mutation.kind === "create-file") await workspaceFiles.createFile(cwd, mutation.target);
      else if (mutation.kind === "create-folder")
        await workspaceFiles.mkdir(cwd, mutation.target, { exclusive: true });
      else await workspaceFiles.rename(cwd, mutation.source, mutation.target);
      updateDraft(null);
      if (mutation.kind === "rename") {
        forgetSubtree(mutation.source);
        refreshInspectorAfterRename(mutation.source, mutation.target, cwd);
      }
      // The root listing is capped, so pin the new path to keep it on screen.
      if (parentDir(mutation.target) === "") rememberRootPath(mutation.target);
      await refresh();
      if (mutation.kind === "create-file") {
        toast(t("files.fileCreated", { name: baseName(mutation.target) }), "success");
        void pinnedFileInspector(mutation.target, baseName(mutation.target), undefined, cwd).then(
          (inspector) => openInspector(inspector),
        );
      } else if (mutation.kind === "create-folder")
        toast(t("files.folderCreated", { name: mutation.target }), "success");
      else toast(t("files.renamed", { name: baseName(mutation.target) }), "success");
    } catch (error) {
      const errorKind = editErrorFor(error);
      // A cancel during the request already cleared the draft; do not resurrect it.
      if (draftRef.current) updateDraft({ ...current, saving: false, error: errorKind });
      if (errorKind === "request")
        toast(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const revealEntry = async (entry: FileListEntry) => {
    closeMenu();
    try {
      await workspaceFiles.reveal(cwd, entry.path);
    } catch (error) {
      toast(error instanceof Error ? error.message : t("files.revealError"), "error");
    }
  };

  const downloadEntry = async (entry: FileListEntry) => {
    closeMenu();
    try {
      await downloadWorkspaceFile(cwd, entry.path, entry.name);
    } catch (error) {
      toast(error instanceof Error ? error.message : t("files.downloadError"), "error");
    }
  };

  const deleteEntry = async (entry: FileListEntry) => {
    closeMenu();
    // Folder deletion removes the whole subtree; the confirmation names that.
    const approved = await confirm({
      title: entry.isDir ? t("files.deleteFolderTitle") : t("files.deleteFileTitle"),
      message: entry.isDir
        ? t("files.deleteFolderConfirm", { name: entry.name })
        : t("files.deleteConfirm", { name: entry.name }),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!approved) return;
    try {
      await workspaceFiles.remove(cwd, entry.path, { recursive: entry.isDir });
      await refresh();
      toast(t("files.deleted", { name: entry.name }), "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : t("files.deleteError"), "error");
    }
  };

  return { commitDraft, deleteEntry, downloadEntry, revealEntry };
}
