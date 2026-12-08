import { lazy, Suspense, useCallback, useState, type ReactNode } from "react";
import { LayerProvider } from "@astryxdesign/core/Layer";
import { useToast } from "@astryxdesign/core/Toast";
import { Button } from "@astryxdesign/core/Button";
import { CheckCircle2, CircleAlert, Info } from "lucide-react";
import { FeedbackContext, type ConfirmOptions, type ToastTone, type ToastAction } from "./feedback-context";

const FeedbackConfirmDialog = lazy(() =>
  import("./FeedbackConfirmDialog").then((m) => ({ default: m.FeedbackConfirmDialog })),
);

const toastIndicators = {
  error: { Icon: CircleAlert, color: "text-error-text" },
  success: { Icon: CheckCircle2, color: "text-ok-text" },
  info: { Icon: Info, color: "text-accent" },
};

function FeedbackInner({ children }: { children: ReactNode }) {
  const showToast = useToast();
  const [confirmation, setConfirmation] = useState<(ConfirmOptions & { resolve: (value: boolean) => void }) | null>(null);

  const toast = useCallback((message: string, tone: ToastTone = "info", action?: ToastAction) => {
    const { Icon, color } = toastIndicators[tone];
    const toastAction = tone === "error" ? undefined : action;
    const dismiss = showToast({
      type: tone === "error" ? "error" : "info",
      isAutoHide: true,
      autoHideDuration: tone === "error" ? 4000 : toastAction ? 8000 : 3500,
      endContent: toastAction && (
        <Button size="sm" variant="secondary" label={toastAction.label} onClick={() => {
          dismiss();
          toastAction.onClick();
        }} />
      ),
      body: (
        <span className="flex items-start gap-2.5">
          <Icon size={16} className={`mt-0.5 shrink-0 ${color}`} aria-hidden="true" />
          <span className="min-w-0">{message}</span>
        </span>
      ),
    });
  }, [showToast]);

  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        setConfirmation({ ...options, resolve });
      }),
    [],
  );

  const finishConfirmation = (value: boolean) => {
    confirmation?.resolve(value);
    setConfirmation(null);
  };

  return (
    <FeedbackContext.Provider value={{ toast, confirm }}>
      {children}
      {confirmation && (
        <Suspense fallback={null}>
          <FeedbackConfirmDialog confirmation={confirmation} onFinish={finishConfirmation} />
        </Suspense>
      )}
    </FeedbackContext.Provider>
  );
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  return (
    <LayerProvider toast={{ position: "topEnd", maxVisible: 4 }}>
      <FeedbackInner>{children}</FeedbackInner>
    </LayerProvider>
  );
}
