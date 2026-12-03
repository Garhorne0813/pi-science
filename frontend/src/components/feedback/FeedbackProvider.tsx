import { lazy, Suspense, useCallback, useState, type ReactNode } from "react";
import { LayerProvider } from "@astryxdesign/core/Layer";
import { useToast } from "@astryxdesign/core/Toast";
import { CheckCircle2 } from "lucide-react";
import { FeedbackContext, type ConfirmOptions, type ToastTone } from "./feedback-context";

const FeedbackConfirmDialog = lazy(() =>
  import("./FeedbackConfirmDialog").then((m) => ({ default: m.FeedbackConfirmDialog })),
);

function FeedbackInner({ children }: { children: ReactNode }) {
  const showToast = useToast();
  const [confirmation, setConfirmation] = useState<(ConfirmOptions & { resolve: (value: boolean) => void }) | null>(null);

  const toast = useCallback((message: string, tone: ToastTone = "info") => {
    if (tone === "error") {
      showToast({
        type: "error",
        isAutoHide: true,
        autoHideDuration: 4000,
        body: message,
      });
      return;
    }
    showToast({
      type: "info",
      isAutoHide: true,
      autoHideDuration: 3500,
      body:
        tone === "success"
          ? (
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 size={16} className="shrink-0 text-ok-text" aria-hidden="true" />
              <span>{message}</span>
            </span>
          )
          : message,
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
