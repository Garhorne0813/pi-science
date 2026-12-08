import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogHeader } from "../ui/Dialog";
import { useUiStore } from "@/lib/ui";

export function InspectorCloseDialog({ onCancel }: { onCancel?: () => void }) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const request = useUiStore((state) => state.inspectorCloseRequest);
  const edits = useUiStore((state) => state.inspectorEdits);
  const tabs = useUiStore((state) => state.inspectorTabs);
  const resolve = useUiStore((state) => state.resolveInspectorClose);
  if (!request) return null;

  const affected = tabs.filter(({ id }) => request.ids.includes(id) && (edits[id]?.dirty || edits[id]?.saving));
  const saving = request.saving || affected.some(({ id }) => edits[id]?.saving);
  const waitingForCells = affected.some(({ id }) => edits[id]?.dirty && !edits[id].canSave);
  const finish = async (action: Parameters<typeof resolve>[0]) => {
    if (action === "cancel" && !useUiStore.getState().inspectorCloseRequest?.saving) onCancel?.();
    await resolve(action);
    if (useUiStore.getState().inspectorCloseRequest) return;
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const target = document.querySelector<HTMLElement>('.preview-tab-bar [role="tab"][aria-selected="true"]')
        ?? document.querySelector<HTMLElement>("[data-preview-tree-toggle]:not([disabled])")
        ?? document.getElementById("main-content");
      target?.focus({ preventScroll: true });
    });
  };
  const button = "rounded-input px-3 py-2 text-ui-label hover:bg-surface-hover disabled:opacity-50";

  return (
    <Dialog isOpen aria-describedby={descriptionId} purpose={request.saving ? "required" : "form"} onOpenChange={(open) => { if (!open) void finish("cancel"); }}>
      <DialogHeader title={t("inspector.unsavedTitle")} />
      <p id={descriptionId} className="text-ui-label text-muted">{t("inspector.unsavedDescription")}</p>
      {affected.length > 0 && <ul className="my-2 max-h-40 list-disc overflow-auto pl-5 text-ui-label">
        {affected.map(({ id, data }) => <li key={id} className="break-all">{"path" in data ? data.path : id}</li>)}
      </ul>}
      {saving && <p role="status" className="text-ui-label text-muted">{t("inspector.savingTabs")}</p>}
      {!saving && waitingForCells && <p role="status" className="text-ui-label text-muted">{t("inspector.waitingForCells")}</p>}
      {request.failed && <p role="alert" className="text-ui-label text-error-text">{t("inspector.closeSaveFailed")}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" data-autofocus className={button} disabled={request.saving} onClick={() => void finish("cancel")}>{t("common.cancel")}</button>
        <button type="button" className={button} disabled={saving} onClick={() => void finish("discard")}>{t("common.discard")}</button>
        <button type="button" className={button + " bg-accent-fill text-accent-fg hover:bg-accent-fill"} disabled={saving || waitingForCells} onClick={() => void finish("save")}>{t("inspector.saveAndClose")}</button>
      </div>
    </Dialog>
  );
}
