import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { useTranslation } from "react-i18next";
import type { ConfirmOptions } from "./feedback-context";

export function FeedbackConfirmDialog({
  confirmation,
  onFinish,
}: {
  confirmation: ConfirmOptions;
  onFinish: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onFinish(false);
      }}
      title={confirmation.title}
      description={confirmation.message}
      cancelLabel={t("common.cancel")}
      actionLabel={confirmation.confirmLabel || t("common.ok")}
      actionVariant={confirmation.destructive ? "destructive" : "primary"}
      onAction={() => onFinish(true)}
      className="ui-dialog"
    />
  );
}
