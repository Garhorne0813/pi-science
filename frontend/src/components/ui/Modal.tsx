import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "../../lib/ui";
import { Dialog, DialogHeader, Layout, LayoutContent, LayoutFooter } from "./Dialog";

export function Modal({
  title,
  onClose,
  children,
  contentClassName,
  overlayClassName: _overlayClassName,
  bodyClassName,
  footer,
  restoreFocusTo,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  contentClassName?: string;
  overlayClassName?: string;
  bodyClassName?: string;
  footer?: ReactNode;
  restoreFocusTo?: HTMLElement | null;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    return () => {
      if (restoreFocusTo?.isConnected) {
        restoreFocusTo.focus();
      }
    };
  }, [restoreFocusTo]);

  return (
    <Dialog
      ref={dialogRef}
      isOpen
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      width={560}
      maxHeight="86vh"
      padding={0}
      purpose="info"
      className={cn("overflow-hidden", contentClassName)}
      onKeyDown={(event) => {
        // Native <dialog> handles Escape via Astryx's layer stack on document,
        // so keep key events from bubbling through parent React trees.
        if (event.key !== "Escape") {
          event.stopPropagation();
        }
      }}
    >
      <Layout
        header={
          <DialogHeader
            title={title}
            hasDivider
            onOpenChange={(open) => {
              if (!open) onClose();
            }}
          />
        }
        content={<LayoutContent className={cn("px-6 py-5", bodyClassName)}>{children}</LayoutContent>}
        footer={footer ? <LayoutFooter hasDivider className="px-6 py-3.5">{footer}</LayoutFooter> : undefined}
      />
    </Dialog>
  );
}
