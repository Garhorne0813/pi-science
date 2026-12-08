import { useContext, type HTMLAttributes, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Download, Ellipsis } from "lucide-react";
import { Icon, IconButton } from "../ui/Icon";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/ui";
import { downloadWorkspaceFile } from "@/lib/workspace";
import { FeedbackContext } from "../feedback/feedback-context";

/** Shared chrome only: each viewer owns its scientific controls and canvas. */
export function ViewerToolbar({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  const { t } = useTranslation();
  return <div role="group" aria-label={t("filePreview.viewerToolbar")} className={cn("preview-toolbar", className)} {...props} />;
}

export function ViewerStatusBar({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("preview-status", className)} {...props} />;
}

export function FileToolbar({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return <header className={cn("preview-file-toolbar min-h-9", className)} {...props} />;
}

export function PreviewMoreMenu({ children, header }: { children: ReactNode; header?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <DropdownMenu alignment="end" menuWidth={220} menuMaxHeight={440} header={header} renderTrigger={(props) => (
      <IconButton {...props} icon={Ellipsis} label={t("inspector.moreActions")} size="standard" className="preview-touch-control" />
    )}>{children}</DropdownMenu>
  );
}

export function PreviewDownloadItem({ cwd, path, filename }: { cwd: string; path: string; filename: string }) {
  const { t } = useTranslation();
  const feedback = useContext(FeedbackContext);
  return <DropdownMenuItem icon={<Icon icon={Download} />} label={t("inspector.download")}
    onClick={() => void downloadWorkspaceFile(cwd, path, filename)
      .catch((cause: unknown) => feedback?.toast(cause instanceof Error ? cause.message : t("files.downloadError"), "error"))} />;
}
