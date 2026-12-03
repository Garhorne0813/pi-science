import { useEffect, useRef, useState } from "react";
import { Popover } from "@astryxdesign/core/Popover";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { Info, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { QuestionnaireOption } from "../../lib/agent-runtime";
import { MarkdownViewer } from "../markdown-viewer/MarkdownViewer";

/** Details live outside the scroll body so they never increase the Composer height. */
export function QuestionnaireOptionDetails({ option, active, disabled }: { option: QuestionnaireOption; active: boolean; disabled: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(false);
  const [allowHint, setAllowHint] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!active || disabled) { setOpen(false); setHint(false); } }, [active, disabled]);
  const label = t("interaction.previewOption", { option: option.label });
  const isPopoverOpen = open && active && !disabled;

  if (!option.description && !option.preview) return null;

  const popoverBody = isPopoverOpen ? (
    <div className="flex max-h-[min(360px,calc(100dvh-24px))] min-h-0 flex-col overflow-hidden text-sm text-text">
      <div className="flex shrink-0 items-center gap-3 border-b border-faint px-4 py-2">
        <span className="min-w-0 flex-1 truncate font-medium">{option.label}</span>
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={() => setOpen(false)}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-input text-muted hover:bg-surface-2"
        >
          <X size={14} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain break-words px-4 py-3">
        {option.description && <p className="mb-2 text-sm text-muted">{option.description}</p>}
        {option.preview && <MarkdownViewer>{option.preview}</MarkdownViewer>}
      </div>
    </div>
  ) : null;

  return (
    <div className="contents">
      <Popover
        isOpen={isPopoverOpen}
        onOpenChange={(value) => {
          setOpen(value);
          if (value) {
            setAllowHint(false);
            setHint(false);
          }
        }}
        isEnabled={!disabled && active}
        placement="above"
        alignment="end"
        width={360}
        padding={0}
        label={label}
        hasCloseButton={false}
        className="max-h-[360px] overflow-hidden"
        content={popoverBody}
      >
        {(triggerProps) => (
          <button
            {...triggerProps}
            ref={(node) => {
              triggerRef.current = node;
              triggerProps.ref(node);
            }}
            type="button"
            disabled={disabled}
            onPointerMove={() => { if (!open) setAllowHint(true); }}
            onBlur={() => { if (!open) setAllowHint(true); }}
            aria-label={label}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-input text-muted hover:bg-surface-2 hover:text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          >
            <Info size={14} />
          </button>
        )}
      </Popover>
      <Tooltip
        anchorRef={triggerRef}
        content={hint && option.description ? <span className="line-clamp-3 max-w-[260px] break-words text-xs">{option.description}</span> : null}
        placement="above"
        delay={200}
        isEnabled={Boolean(option.description) && allowHint && !open && active && !disabled}
        onOpenChange={setHint}
      />
    </div>
  );
}
