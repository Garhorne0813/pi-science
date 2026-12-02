import * as Dialog from "@radix-ui/react-dialog";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/ui";
import { FeedbackContext, type ConfirmOptions, type ToastTone, type ToastAction } from "./feedback-context";

type Toast = { id: number; message: string; tone: ToastTone; action?: ToastAction };

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const nextId = useRef(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirmation, setConfirmation] = useState<(ConfirmOptions & { resolve: (value: boolean) => void }) | null>(null);

  const toast = useCallback((message: string, tone: ToastTone = "info", action?: ToastAction) => {
    const id = ++nextId.current;
    setToasts((current) => [...current, { id, message, tone, action }]);
    globalThis.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== id)), action ? 8000 : 3500);
  }, []);

  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>((resolve) => {
    // Capture the trigger synchronously: the confirm dialog autoFocuses its
    // cancel button on render, which would otherwise become the recorded
    // activeElement and be gone by the time we restore focus.
    lastFocused.current = document.activeElement as HTMLElement | null;
    setConfirmation({ ...options, resolve });
  }), []);

  const finishConfirmation = (value: boolean) => {
    confirmation?.resolve(value);
    setConfirmation(null);
  };

  // Restore focus to the element that opened the confirm dialog, so keyboard
  // users do not end up on <body> (where the settings modal Escape/Tab handlers
  // would no longer fire) after cancelling.
  const lastFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!confirmation && lastFocused.current) {
      lastFocused.current.focus();
      lastFocused.current = null;
    }
  }, [confirmation]);

  useEffect(() => {
    if (!confirmation) return;
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); confirmation.resolve(false); setConfirmation(null); } };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [confirmation]);

  return (
    <FeedbackContext.Provider value={{ toast, confirm }}>
      {children}
      <div className="pointer-events-none fixed right-4 top-4 z-[100] flex w-[min(360px,calc(100vw-32px))] flex-col gap-2" aria-live="polite">
        {toasts.map((item) => {
          const Icon = item.tone === "success" ? CheckCircle2 : item.tone === "error" ? XCircle : Info;
          return (
            <div key={item.id} className={cn("ui-popover pointer-events-auto flex items-start gap-2.5 rounded-card px-3.5 py-3 text-ui-label", item.tone === "error" ? "border-error/30 text-error-text" : item.tone === "success" ? "border-ok/30 text-ok-text" : "text-text")}>
              <Icon size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 leading-5">{item.message}</span>
              {item.action && <button type="button" className="shrink-0 font-medium underline" onClick={() => {
                setToasts((current) => current.filter((toastItem) => toastItem.id !== item.id));
                item.action?.onClick();
              }}>{item.action.label}</button>}
              <button type="button" aria-label={t("common.close")} onClick={() => setToasts((current) => current.filter((toastItem) => toastItem.id !== item.id))} className="flex h-6 w-6 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-hover hover:text-text"><X size={14} /></button>
            </div>
          );
        })}
      </div>
      {confirmation && (
        <Dialog.Root open onOpenChange={(open) => { if (!open) finishConfirmation(false); }}><Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[140] bg-black/35 backdrop-blur-[2px]" />
          <Dialog.Content role="alertdialog" aria-labelledby="confirm-title" aria-describedby="confirm-description" onEscapeKeyDown={(event) => event.stopPropagation()} className="ui-dialog fixed left-1/2 top-1/2 z-[141] w-[calc(100%_-_32px)] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-large p-6">
            <div className="flex items-start gap-3.5">
              <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-full", confirmation.destructive ? "bg-error/10 text-error-text" : "bg-warn/10 text-warn-text")}>
                <AlertTriangle size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <Dialog.Title id="confirm-title" className="text-ui-body font-semibold tracking-tight text-text">{confirmation.title}</Dialog.Title>
                <Dialog.Description id="confirm-description" className="mt-1.5 text-ui-label leading-relaxed text-muted">{confirmation.message}</Dialog.Description>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-2">
              <button type="button" autoFocus onClick={() => finishConfirmation(false)} className="h-control rounded-input border border-border bg-surface-raised px-3.5 text-ui-label text-text transition-colors hover:bg-surface-hover">{t("common.cancel")}</button>
              <button type="button" onClick={() => finishConfirmation(true)} className={cn("h-control rounded-input px-3.5 text-ui-label font-medium text-accent-fg transition-opacity hover:opacity-90", confirmation.destructive ? "bg-error-fill" : "bg-accent-fill")}>{confirmation.confirmLabel || t("common.ok")}</button>
            </div>
          </Dialog.Content>
        </Dialog.Portal></Dialog.Root>
      )}
    </FeedbackContext.Provider>
  );
}
