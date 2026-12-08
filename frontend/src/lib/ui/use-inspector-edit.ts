import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useUiStore } from "./store";

/** Share one write lock between the editor's Save button and tab closing. */
export function useInspectorEdit(
  tabId: string | undefined,
  dirty: boolean,
  canSave: boolean,
  write: () => Promise<boolean>,
) {
  const [saving, setSaving] = useState(false);
  const pending = useRef<Promise<boolean> | null>(null);
  const latest = useRef({ dirty, canSave, write });
  useLayoutEffect(() => {
    latest.current = { dirty, canSave, write };
  });

  const save = useCallback((): Promise<boolean> => {
    if (pending.current) return pending.current;
    const current = latest.current;
    if (!current.canSave) return Promise.resolve(false);
    setSaving(true);
    if (tabId) {
      const state = useUiStore.getState();
      const edit = state.inspectorEdits[tabId];
      if (edit) state.setInspectorEdit(tabId, { ...edit, saving: true });
    }
    pending.current = Promise.resolve().then(current.write).finally(() => {
      pending.current = null;
      if (tabId) {
        const state = useUiStore.getState();
        const edit = state.inspectorEdits[tabId];
        if (edit) state.setInspectorEdit(tabId, { ...edit, saving: false });
      }
      setSaving(false);
    });
    return pending.current;
  }, [tabId]);

  useLayoutEffect(() => {
    if (tabId) useUiStore.getState().setInspectorEdit(tabId, { dirty, canSave, saving, save });
  }, [tabId, dirty, canSave, saving, save]);

  useLayoutEffect(() => () => {
    if (tabId) useUiStore.getState().setInspectorEdit(tabId, null);
  }, [tabId]);

  return { saving, save };
}
