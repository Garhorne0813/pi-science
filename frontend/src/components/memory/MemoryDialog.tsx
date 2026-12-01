import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/ui";
import { Dialog, DialogHeader, Layout, LayoutContent, LayoutFooter } from "../ui/Dialog";
import { IconButton } from "../ui/Icon";

/** Shared responsive modal built on Astryx Dialog + Layout. */
export function MemoryDialog({
  title,
  close,
  children,
  footer,
  size = "default",
  scrollBody = true,
  busy = false,
  fallbackFocus,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: "default" | "editor" | "wide";
  scrollBody?: boolean;
  busy?: boolean;
  fallbackFocus?: () => HTMLElement | null;
}) {
  const { t } = useTranslation();
  const isCompact = useMediaQuery("(max-width: 639px)", false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const opener = useRef(document.activeElement as HTMLElement | null);
  const recordId = useRef(
    opener.current?.closest("[data-memory-id]")?.getAttribute("data-memory-id"),
  );

  // Mark the first enabled input/textarea with data-autofocus before Dialog's
  // useEffect runs so Astryx focuses the form field instead of the heading.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (dialog.querySelector('[data-autofocus]:not([data-autofocus="dialog-title"])')) return;
    const field = dialog.querySelector<HTMLElement>("input:not([disabled]), textarea:not([disabled])");
    field?.setAttribute("data-autofocus", "");
  }, []);

  const fallbackFocusRef = useRef(fallbackFocus);
  fallbackFocusRef.current = fallbackFocus;

  useEffect(() => {
    const openerEl = opener.current;
    const id = recordId.current;
    return () => {
      queueMicrotask(() => {
        if (openerEl?.isConnected) {
          if (document.activeElement !== openerEl) openerEl.focus();
          return;
        }
        const card = id
          ? [...document.querySelectorAll<HTMLElement>("[data-memory-id]")].find(
              (node) => node.dataset.memoryId === id,
            )
          : undefined;
        const target =
          card?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]') ??
          fallbackFocusRef.current?.();
        target?.focus();
      });
    };
  }, []);

  const width =
    size === "wide"
      ? "min(1000px, calc(100vw - 32px))"
      : size === "editor"
        ? "min(760px, calc(100vw - 32px))"
        : "min(720px, calc(100vw - 32px))";

  const handleOpenChange = (open: boolean) => {
    if (!open && !busy) close();
  };

  return (
    <Dialog
      ref={dialogRef}
      isOpen
      onOpenChange={handleOpenChange}
      width={isCompact ? "100vw" : width}
      maxHeight="90dvh"
      position={isCompact ? { bottom: 0, start: 0, end: 0 } : undefined}
      style={
        isCompact
          ? { height: "90dvh", maxWidth: "100vw", borderRadius: "16px 16px 0 0" }
          : undefined
      }
      padding={0}
      purpose="info"
      className={cn("ui-dialog overflow-hidden", !scrollBody && "flex flex-col")}
    >
      <Layout
        header={
          <DialogHeader
            title={title}
            hasDivider
            onOpenChange={busy ? undefined : handleOpenChange}
            endContent={
              busy ? (
                <IconButton
                  icon={X}
                  label={t("common.close")}
                  disabled
                  size="standard"
                  onClick={() => undefined}
                />
              ) : undefined
            }
          />
        }
        content={
          <LayoutContent
            className={
              scrollBody
                ? "p-5"
                : "flex min-h-0 flex-col overflow-hidden p-0"
            }
          >
            {children}
          </LayoutContent>
        }
        footer={
          footer ? (
            <LayoutFooter hasDivider className="px-5 py-4">
              {footer}
            </LayoutFooter>
          ) : undefined
        }
      />
    </Dialog>
  );
}
