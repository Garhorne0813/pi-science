import { ChevronDown, Minus, Plus } from "lucide-react";
import { DropdownMenu, DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { useTranslation } from "react-i18next";
import { Icon, IconButton } from "../ui/Icon";

export const clampPreviewScale = (scale: number) => Math.max(0.25, Math.min(4, Math.round(scale * 100) / 100));

export function PreviewZoomItems({ scale, onChange }: { scale: number; onChange: (scale: number) => void }) {
  const { t } = useTranslation();
  return (
    <>
      <DropdownMenuItem icon={<Icon icon={Minus} />} label={t("filePreview.zoomOut")} isDisabled={scale <= 0.25}
        onClick={() => onChange(clampPreviewScale(scale - 0.1))} />
      <DropdownMenuItem icon={<Icon icon={Plus} />} label={t("filePreview.zoomIn")} isDisabled={scale >= 4}
        onClick={() => onChange(clampPreviewScale(scale + 0.1))} />
      <DropdownMenuItem label={t("filePreview.resetZoom")} onClick={() => onChange(1)} />
      <DropdownMenuDivider />
      {[25, 50, 75, 125, 150, 200, 300, 400].map((percent) => (
        <DropdownMenuItem key={percent} label={`${percent}%`} aria-current={scale === percent / 100 || undefined}
          onClick={() => onChange(percent / 100)} />
      ))}
    </>
  );
}

export function PreviewZoomControls({ scale, onChange, wide = false }: { scale: number; onChange: (scale: number) => void; wide?: boolean }) {
  const { t } = useTranslation();
  const percent = `${Math.round(scale * 100)}%`;
  return (
    <div className="flex shrink-0 items-center rounded-input bg-surface-2" role="group" aria-label={t("filePreview.fontSize")}>
      {wide && <IconButton icon={Minus} label={t("filePreview.zoomOut")} size="compact" disabled={scale <= 0.25} onClick={() => onChange(clampPreviewScale(scale - 0.1))} />}
      <DropdownMenu alignment="end" menuWidth={180} renderTrigger={(props) => (
        <button {...props} type="button" title={t("filePreview.fontSize")} aria-label={t("inspector.zoomLevel", { percent })}
          className="preview-action min-w-12 px-1 text-ui-caption tabular-nums">
          {percent}<Icon icon={ChevronDown} size={12} />
        </button>
      )}>
        <PreviewZoomItems scale={scale} onChange={onChange} />
      </DropdownMenu>
      {wide && <IconButton icon={Plus} label={t("filePreview.zoomIn")} size="compact" disabled={scale >= 4} onClick={() => onChange(clampPreviewScale(scale + 0.1))} />}
    </div>
  );
}
