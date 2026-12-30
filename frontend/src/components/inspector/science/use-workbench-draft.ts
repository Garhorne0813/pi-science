import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { workbenchSchema, type Panel, type SavedBoard, type Workbench } from "@pi-science/contracts/workbench";
import { ApiError, apiRequest } from "@/lib/client/api";
import { randomUUID } from "@/lib/client/random-id";
import { useInspectorEdit } from "@/lib/ui/use-inspector-edit";
import { sourceUrl } from "./data";

type Summary = { id: string; revision: number; title: string };
export type Seen = Map<string, { hash: string; etag: string | null }>;
export type WorkbenchEditState = { dirty: boolean; busy: boolean; canSave: boolean; save: () => Promise<boolean>; error?: string };

export function useWorkbenchDraft({
  cwd, title, tabId, inspectorVisible, seen, onEditState, onSaved, onAccept, onReset, rememberSavedView, onInputFailure,
}: {
  cwd: string;
  title: string;
  tabId?: string;
  inspectorVisible: boolean;
  seen: Seen;
  onEditState?: (state: WorkbenchEditState) => void;
  onSaved?: (id: string) => void;
  onAccept: (board: SavedBoard, sameBoard: boolean) => void;
  onReset: () => void;
  rememberSavedView: (board: SavedBoard) => void;
  onInputFailure: (panelId?: string) => void;
}) {
  const { t } = useTranslation();
  const workspace = useRef(cwd);
  useLayoutEffect(() => { workspace.current = cwd; }, [cwd]);
  const [pageHidden, setPageHidden] = useState(() => document.hidden);
  useEffect(() => {
    const update = () => setPageHidden(document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const [board, setBoard] = useState<SavedBoard>(() => ({
    id: randomUUID(),
    revision: 0,
    spec: { title: title, template: "auto", panels: [] },
  }));
  const { spec, id, revision } = board;
  const { panels } = spec;
  const [list, setList] = useState<Summary[]>([]);
  const [error, setError] = useState("");
  const [running, setBusy] = useState(false);

  const [dirty, setDirty] = useState(false);
  const editEpoch = useRef(0);
  const dirtyRef = useRef(false);
  const mounted = useRef(true);
  const operation = useRef(false);
  // A StrictMode effect replay invalidates the first request but preserves refs.
  // Clear the token so the same inspector intent can be retried after it settles.
  const processed = useRef("");
  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    editEpoch.current++;
    setDirty(true);
  }, []);
  const clean = () => { dirtyRef.current = false; setDirty(false); };
  const invalidateLoad = useCallback(() => {
    mounted.current = false;
    editEpoch.current++;
    processed.current = "";
  }, []);
  useEffect(() => { mounted.current = true; return invalidateLoad; }, [invalidateLoad]);

  const onTableMismatch = useCallback((table: Panel) => {
    markDirty();
    setBoard((current) => ({
      ...current,
      spec: {
        ...current.spec,
        panels: current.spec.panels.map((p) =>
          p === table ? { ...p, anchorSha256: undefined, tableSha256: undefined } : p,
        ),
      },
    }));
  }, [markDirty]);
  const [copyFrom, setCopyFrom] = useState<{ id: string; revision: number }>();
  const [changed, setChanged] = useState(false);
  const { saving, save: saveDraft } = useInspectorEdit(
    tabId,
    dirty,
    dirty && !running && workbenchSchema.safeParse(spec).success,
    () => run(save),
  );
  const busy = running || saving;
  const canSave = dirty && !busy && workbenchSchema.safeParse(spec).success;
  useLayoutEffect(() => {
    onEditState?.({ dirty, busy, canSave, save: saveDraft, error: error || undefined });
  }, [onEditState, dirty, busy, canSave, saveDraft, error]);
  const saveShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (!inspectorVisible || document.hidden) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s" && canSave) {
      event.preventDefault();
      void saveDraft();
    }
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => saveShortcut(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  const [conflict, setConflict] = useState(false);
  const [latestRevision, setLatestRevision] = useState<number>();
  const sync = useEffectEvent((event: Event) => {
    const next = (event as CustomEvent<Summary & { cwd: string }>).detail;
    if (next.cwd !== cwd) return;
    if (next.id !== id || next.revision <= revision) return loadList();
    setLatestRevision(next.revision);
    if (dirtyRef.current || busy || operation.current) setConflict(true);
    else void run(() => open(id));
  });
  useEffect(() => {
    const listener = (event: Event) => sync(event);
    window.addEventListener("workbench.synced", listener);
    return () => window.removeEventListener("workbench.synced", listener);
  }, []);
  const pending = useRef<{ board: SavedBoard; request: string } | null>(null);
  const api = (suffix = "") => "/api/workbenches" + suffix + "?" + new URLSearchParams({ cwd });
  const refresh = () => apiRequest<Summary[]>(api()).then(setList);
  const reconcile = useEffectEvent((items: Summary[]) => {
    setList(items);
    if (!revision) return;
    const latest = items.find((item) => item.id === id);
    if (!latest || latest.revision <= revision) return;
    setLatestRevision(latest.revision);
    if (dirtyRef.current || busy || operation.current) setConflict(true);
    else void run(() => open(id));
  });
  const loadList = useEffectEvent(() => {
    const scope = cwd;
    void apiRequest<Summary[]>(api())
      .then((items) => { if (mounted.current && workspace.current === scope) reconcile(items); })
      .catch(() => { if (mounted.current) setError(t("science.failed")); });
  });
  useEffect(() => {
    if (!inspectorVisible || pageHidden) return;
    loadList();
    const check = () => {
      if (!document.hidden) loadList();
    };
    const timer = setInterval(check, 15000);
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [cwd, inspectorVisible, pageHidden]);
  function edit(patch: Partial<Workbench>) {
    if (busy || operation.current) return;
    markDirty();
    setError("");
    setBoard((b) => ({ ...b, spec: { ...b.spec, ...patch } }));
  }
  async function run(action: () => Promise<void>) {
    if (operation.current) return false;
    operation.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.message === "input_changed") { setChanged(true); setError(t("science.changed")); }
      else if (e instanceof ApiError && e.message === "input_too_large")
        setError(t("science.tooLargeToSave", { path: (e.detail as { path: string }).path }));
      else if (e instanceof ApiError && e.message === "input_pending")
        setError(t("science.pending", { path: (e.detail as { path: string }).path }));
      else if (e instanceof ApiError && e.status === 409) { setConflict(true); const next = (e.detail as { revision?: number } | undefined)?.revision; if (typeof next === "number") setLatestRevision(next); }
      else if (e instanceof ApiError && (e.detail as { path?: string } | undefined)?.path) {
        const detail = e.detail as { path: string; panelId?: string };
        setError(t("science.inputFailure", { path: detail.path }));
        onInputFailure(detail.panelId);
      }
      else if (e instanceof Error && e.message === "draft_changed") {
        // A newer edit or StrictMode's simulated unmount invalidated this read.
        // It is not a project-file failure; the current intent remains retryable.
      } else if (!(e instanceof Error && e.message === "saved_superseded")) setError(t("science.failed"));
      return false;
    } finally {
      operation.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function open(key: string) {
    const epoch = editEpoch.current;
    const next = await apiRequest<SavedBoard>(api("/" + key));
    if (!mounted.current || workspace.current !== cwd || epoch !== editEpoch.current) throw new Error("draft_changed");
    accept(next);
  }
  function accept(next: SavedBoard) {
    const sameBoard = next.id === id;
    setCopyFrom(undefined);
    setChanged(false);
    if (!sameBoard) seen.clear();
    setBoard({ ...next, spec: workbenchSchema.parse(next.spec) });
    onAccept(next, sameBoard);
    setConflict(false);
    setLatestRevision(undefined);
    clean();
  }
  async function save() {
    if (!workbenchSchema.safeParse(spec).success) throw new Error("invalid");
    const observed = Object.fromEntries(
      panels.map((p) => [
        p.id,
        Object.fromEntries(
          (["source", "density", "mapping"] as const).flatMap((role) => {
            const s = p[role];
            if (!s || s.sha256) return [];
            const info = seen.get(p.id + sourceUrl(cwd, id, s));
            return info ? [[role, info.hash]] : [];
          }),
        ),
      ]),
    );
    if (pending.current?.board !== board) pending.current = { board, request: randomUUID() };
    const epoch = editEpoch.current;
    const saved = await apiRequest<SavedBoard | { id: string; revision: number; superseded?: boolean }>(api(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        expected_revision: revision,
        observed,
        copyFrom,
        request_id: pending.current.request,
        spec,
      }),
    });
    if (!mounted.current) return;
    // A committed POST is not contingent on a second GET. Legacy receipts that
    // lack the original spec must not replace this draft with a newer revision.
    if (!("spec" in saved)) {
      setConflict(true);
      setLatestRevision(saved.revision);
      setError(t("science.savedSuperseded", { revision: saved.revision }));
      throw new Error("saved_superseded");
    }
    if (epoch !== editEpoch.current) {
      setConflict(true);
      setLatestRevision(saved.revision);
      setError(t("science.savedSuperseded", { revision: saved.revision }));
      throw new Error("saved_superseded");
    }
    rememberSavedView(saved);
    accept(saved);
    onSaved?.(saved.id);
    void refresh().catch(() => setError(t("science.failed")));
  }
  function reset() {
    setCopyFrom(undefined);
    setChanged(false);
    seen.clear();
    setConflict(false);
    clean();
    onReset();
    setError("");
    setBoard({
      id: randomUUID(),
      revision: 0,
      spec: { title: title, template: "auto", panels: [] },
    });
  }

  async function remove() {
    return run(async () => {
      await apiRequest(api("/" + id) + "&revision=" + revision, { method: "DELETE" });
      reset();
      await refresh();
    });
  }
  function copy() {
    setCopyFrom({ id, revision });
    setBoard({ ...board, id: randomUUID(), revision: 0 });
    setConflict(false);
    markDirty();
  }
  return {
    board, copyFrom, pageHidden, list, error, setError, saving, busy, canSave, saveDraft,
    dirty, dirtyRef, operation, processed, markDirty, changed, setChanged,
    conflict, setConflict, latestRevision, onTableMismatch, edit, reset,
    open: (key: string) => run(() => open(key)), remove, copy,
  };
}
