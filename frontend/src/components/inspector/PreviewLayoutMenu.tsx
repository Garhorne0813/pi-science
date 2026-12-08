import { Check, ChevronDown, Columns2, LayoutTemplate, Maximize2, PanelsTopLeft } from "lucide-react";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { useTranslation } from "react-i18next";
import { useUiStore } from "@/lib/ui";
import { notifyInspectorLayoutChange } from "@/lib/ui/inspector-layout";
import { Icon } from "../ui/Icon";

export function PreviewLayoutMenu({ onFocusPreview }: { onFocusPreview?: () => void }) {
  const { t } = useTranslation();
  const inspectorMaximized = useUiStore((state) => state.inspectorMaximized);
  const setExpanded = (expanded: boolean) => {
    useUiStore.getState().setInspectorMaximized(expanded);
    notifyInspectorLayoutChange();
  };

  return (
    <DropdownMenu alignment="end" menuWidth={196} renderTrigger={(props) => (
      <button {...props} type="button" title={t("inspector.layout")} aria-label={t("inspector.layout")}
        className="preview-action hidden lg:inline-flex">
        <Icon icon={LayoutTemplate} size={18} />
        <Icon icon={ChevronDown} size={12} className="preview-layout-chevron" />
      </button>
    )}>
      <DropdownMenuItem icon={<Icon icon={Columns2} />} label={t("inspector.splitPreview")}
        endContent={!inspectorMaximized && <Icon icon={Check} className="text-accent" />}
        aria-current={!inspectorMaximized || undefined} onClick={() => setExpanded(false)} />
      <DropdownMenuItem icon={<Icon icon={PanelsTopLeft} />} label={t("inspector.expandPreview")}
        endContent={inspectorMaximized && <Icon icon={Check} className="text-accent" />}
        aria-current={inspectorMaximized || undefined} onClick={() => setExpanded(true)} />
      {onFocusPreview && <DropdownMenuItem icon={<Icon icon={Maximize2} />} label={t("filePreview.focus")} onClick={onFocusPreview} />}
    </DropdownMenu>
  );
}
