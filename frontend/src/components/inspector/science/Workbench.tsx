import { useCallback, useContext, useEffectEvent, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Atom,
  Ellipsis,
  Eye,
  EyeOff,
  FolderOpen,
  Maximize2,
  Minimize2,
  PanelsTopLeft,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { IconButton } from "@astryxdesign/core/IconButton";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { Layout, LayoutContent } from "@/components/ui/Dialog";
import { SettingsSelectMenu } from "@/components/settings/SettingsSelectMenu";
import { FeedbackContext } from "@/components/feedback/feedback-context";
import { iconForFile } from "@/components/files/file-icon";
import { cn } from "@/lib/ui";
import { useTranslation } from "react-i18next";
import { scienceKind, type ScienceKind } from "@pi-science/contracts/viewers";
import {
  panelSchema,
  workbenchSchema,
  type SavedBoard,
  type Panel,
  type Workbench,
} from "@pi-science/contracts/workbench";
import type { Inspector } from "@/types/thread";
import { ApiError, apiRequest } from "@/lib/client/api";
import { ViewerHost } from "./ViewerHost";
import { CoordinateHub, type LinkState, type Reason, type Status } from "./hub";
import { LinkControls } from "./LinkControls";
import { useInspectorEdit } from "@/lib/ui/use-inspector-edit";
import { WorkbenchFilePicker } from "./WorkbenchFilePicker";
import { useRuntimeStore } from "@/lib/agent-runtime";
import { useMessageQuoteStore } from "@/lib/conversation/message-quote";
import { loadWorkbenchView, storeWorkbenchView, workbenchViewKey, cameraStorageKey } from "./view-state";
import { sourceUrl, probe } from "./data";
import { randomUUID } from "@/lib/client/random-id";

type Entry = Extract<Inspector, { variant: "workbench" }>;
type Summary = { id: string; revision: number; title: string };
export type WorkbenchEditState = { dirty: boolean; busy: boolean; canSave: boolean; save: () => Promise<boolean>; error?: string };

function makePanel(path: string, sha256?: string) {
  return panelSchema.safeParse({
    id: randomUUID(),
    source: { path, sha256, binding: sha256 ? "artifact" : "live" },
    viewerId: "science." + (scienceKind(path) ?? "msa"),
    settingsVersion: 1,
  });
}

function CommitTextInput({
  label,
  value,
  placeholder,
  disabled,
  onDirty,
  onCommit,
}: {
  label: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onDirty?: () => void;
  onCommit: (value: string) => boolean;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const next = draft.trim();
    if (next === value) return;
    if (!onCommit(next)) setDraft(value);
  };
  return (
    <TextInput
      label={label}
      isLabelHidden
      size="sm"
      value={draft}
      placeholder={placeholder}
      isDisabled={disabled}
      containerClassName="min-w-0 flex-1"
      onChange={(next) => {
        setDraft(next);
        if (next !== value) onDirty?.();
      }}
      onBlur={commit}
      onEnter={commit}
    />
  );
}

type Seen = Map<string, { hash: string; etag: string | null }>;
function PanelView({
  seen,
  hidden,
  cwd,
  board,
  revision,
  busy,
  onTableMismatch,
  onObserved,
  panel,
  hub,
}: {
  cwd: string;
  board: string;
  revision: number;
  busy: boolean;
  onTableMismatch: (panel: Panel) => void;
  onObserved: () => void;
  seen: Seen;
  hidden: boolean;
  panel: Panel;
  hub: CoordinateHub;
}) {
  const { t } = useTranslation();
  const url = sourceUrl(cwd, board, panel.source, revision);
  const densityUrl = panel.density && sourceUrl(cwd, board, panel.density, revision);
  const mappingUrl = panel.mapping && sourceUrl(cwd, board, panel.mapping, revision);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  // A new snapshot URL replaces the previous input. Never charge both versions.
  const bytes = [url, densityUrl, mappingUrl].reduce(
    (total, key) => total + (key ? (sizes[key] ?? 0) : 0),
    0,
  );
  const largeInput = bytes > 8 * 1024 * 1024;
  const [visited, setVisited] = useState(!hidden);
  useEffect(() => {
    if (!hidden) {
      setVisited(true);
      return;
    }
    if (largeInput) {
      setVisited(false);
      return;
    }
    // Release dormant workers and decoded data after a short tab-switch grace period.
    const timer = setTimeout(() => setVisited(false), 30000);
    return () => clearTimeout(timer);
  }, [hidden, largeInput]);
  const [content, setContent] = useState<{ url: string; hash: string }>();
  const observe = useCallback(
    (url: string, hash: string, etag: string | null, size: number) => {
      setSizes((prev) => (prev[url] === size ? prev : { ...prev, [url]: size }));
      const previous = seen.get(panel.id + url);
      seen.set(panel.id + url, { hash, etag });
      if (previous?.hash !== hash || previous?.etag !== etag) onObserved();
      if (panel.viewerId === "science.table") {
        setContent({ url, hash });
      }
    },
    [panel.id, panel.viewerId, seen, onObserved],
  );
  const tableHash = content?.url === url ? content.hash : undefined;
  useEffect(() => {
    if (!busy && tableHash && panel.anchorSha256 && panel.tableSha256 !== tableHash)
      onTableMismatch(panel);
  }, [busy, tableHash, panel, onTableMismatch]);
  const [stale, setStale] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    setStale(false);
  }, [url, densityUrl, mappingUrl, reload]);
  useEffect(() => {
    const abort = new AbortController();
    const urls = [
      !panel.density?.sha256 && densityUrl,
      !panel.source.sha256 && url,
      !panel.mapping?.sha256 && mappingUrl,
    ].filter((v): v is string => !!v);
    if (hidden || !visited || !urls.length) return;
    let baseline: string[] | undefined;
    async function check() {
      try {
        const tags = await Promise.all(urls.map((u) => probe(u, abort.signal)));
        if (abort.signal.aborted) return;
        if (
          tags.some((tag, i) => {
            const loaded = seen.get(panel.id + urls[i])?.etag;
            return tag && loaded && tag !== loaded;
          })
        )
          setStale(true);
        if (!baseline) baseline = tags.map((tag) => tag ?? "");
        else if (tags.some((tag, i) => tag && tag !== baseline![i])) setStale(true);
      } catch {
        if (!abort.signal.aborted) setStale(true);
      }
    }
    void check();
    const timer = setInterval(() => void check(), 10000);
    window.addEventListener("focus", check);
    return () => {
      abort.abort();
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [
    url,
    mappingUrl,
    densityUrl,
    panel.density?.sha256,
    reload,
    seen,
    panel.id,
    visited,
    hidden,
    panel.source.sha256,
    panel.mapping?.sha256,
  ]);
  useEffect(() => {
    if (stale) { hub.invalidate(); onObserved(); }
  }, [stale, hub, onObserved]);
  if (!visited) return null;
  if (stale)
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2.5 p-4 text-center">
        <p className="m-0 max-w-xs text-ui-caption leading-relaxed text-muted">{t("science.staleHint")}</p>
        <AstryxButton
          size="sm"
          variant="secondary"
          label={t("science.stale") + " · " + t("science.reload")}
          onClick={() => {
            for (const u of [url, densityUrl, mappingUrl]) if (u) seen.delete(panel.id + u);
            setReload((n) => n + 1);
          }}
        />
      </div>
    );
  return (
    <ViewerHost
      key={url + reload}
      observe={observe}
      anchorSha256={tableHash && panel.tableSha256 === tableHash ? panel.anchorSha256 : undefined}
      kind={panel.viewerId.slice(8) as ScienceKind}
      filename={panel.source.path.split("/").pop()!}
      url={url}
      densityUrl={densityUrl}
      mappingUrl={mappingUrl}
      cameraKey={cameraStorageKey(cwd, board, panel)}
      column={panel.column}
      hub={hub}
      id={panel.id}
    />
  );
}

export default function ScientificWorkbench({
  data,
  visible: inspectorVisible = true,
  tabId,
  controls,
  onEditState,
  onNavigate,
  onSaved,
  onQuote,
  quoteSessionId,
}: {
  data: Entry;
  visible?: boolean;
  tabId?: string;
  controls?: ReactNode;
  onEditState?: (state: WorkbenchEditState) => void;
  onNavigate?: (id: string) => void;
  onSaved?: (id: string) => void;
  onQuote?: (sessionId: string) => void;
  quoteSessionId?: string;
}) {
  const { t } = useTranslation();
  const feedback = useContext(FeedbackContext);
  const confirmAction = useCallback(
    (message: string, options?: { title?: string; confirmLabel?: string; destructive?: boolean }) => {
      if (feedback) {
        return feedback.confirm({
          title: options?.title ?? message,
          message,
          confirmLabel: options?.confirmLabel,
          destructive: options?.destructive,
        });
      }
      return Promise.resolve(window.confirm(message));
    },
    [feedback],
  );
  const askDiscard = useCallback(
    () => confirmAction(t("science.discard"), { title: t("common.discard"), confirmLabel: t("common.discard"), destructive: true }),
    [confirmAction, t],
  );
  const { cwd } = data;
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
    spec: { title: data.title, template: "auto", panels: [] },
  }));
  const { spec, id, revision } = board;
  const { panels, template } = spec;
  const [list, setList] = useState<Summary[]>([]);
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [running, setBusy] = useState(false);
  const [seen] = useState<Seen>(() => new Map());
  const [, setObservationSerial] = useState(0);
  const updateObserved = useCallback(() => setObservationSerial((n) => n + 1), []);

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
  const [refreshKey, setRefreshKey] = useState(0);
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
  const [active, setActive] = useState("");
  const [narrow, setNarrow] = useState(true);
  const [wideToolbar, setWideToolbar] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, { status: Status; reason?: Reason }>>({});
  const [hub] = useState(
    () =>
      new CoordinateHub((key, status, reason) =>
        setStatuses((prev) => {
          const next = { ...prev };
          if (status === undefined) delete next[key];
          else next[key] = { status, reason };
          return next;
        }),
      ),
  );
  const [linkState, setLinkState] = useState<LinkState>(() => hub.linkState());
  useEffect(() => hub.subscribeLinkState(() => setLinkState(hub.linkState())), [hub]);
  const root = useRef<HTMLDivElement>(null);
  const [conflict, setConflict] = useState(false);
  const [latestRevision, setLatestRevision] = useState<number>();
  const activeSessionId = useRuntimeStore((state) => state.cwd === cwd ? state.activeSessionId : null);
  const sessionId = quoteSessionId ?? activeSessionId;
  const [selectionSerial, setSelectionSerial] = useState(0);
  useEffect(() => hub.subscribeSites(() => setSelectionSerial((n) => n + 1)), [hub]);
  // The serial forces recomputation when a viewer emits a selection.
  const selectedResidue = hub.pickedResidue(selectionSerial);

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
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      setNarrow(entry!.contentRect.width < 760);
      setWideToolbar(entry!.contentRect.width >= 960);
    });
    observer.observe(root.current!);
    return () => observer.disconnect();
  }, []);
  function edit(patch: Partial<Workbench>) {
    if (busy || operation.current) return;
    markDirty();
    setError("");
    setBoard((b) => ({ ...b, spec: { ...b.spec, ...patch } }));
  }
  function addMany(paths: string[]) {
    const results = paths.map((path) => makePanel(path));
    if (results.some((result) => !result.success) || panels.length + results.length > 8)
      return setError(t("science.invalid"));
    const added = results.flatMap((result) => result.success ? [result.data] : []);
    if (!added.length) return;
    edit({ panels: [...panels, ...added] });
    setActive(added.at(-1)!.id);
    setMaximized("");
  }
  function add(path: string, sha?: string) {
    const result = makePanel(path, sha);
    if (!result.success || panels.length >= 8) return setError(t("science.invalid"));
    edit({ panels: [...panels, result.data] });
    setMaximized("");
    setActive(result.data.id);
    setPath("");
  }
  const addFromPreview = useEffectEvent(() => {
    if (data.boardId) {
      const key = data.boardId;
      if (!dirty) void run(() => open(key));
      else void askDiscard().then((confirmed) => { if (confirmed) void run(() => open(key)); });
    } else if (data.path) add(data.path, data.sha256);
  });
  useEffect(() => {
    if (busy || operation.current || processed.current === data.token) return;
    processed.current = data.token;
    addFromPreview();
  }, [data.token, busy]);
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
        if (detail.panelId) setActive(detail.panelId);
        setSettingsOpen(true);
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
    const remembered = loadWorkbenchView(cwd, next);
    if (!sameBoard) hub.resetSelection();
    setCopyFrom(undefined);
    setChanged(false);
    if (next.id !== id) {
      seen.clear();
      setStatuses({});
      setRefreshKey((n) => n + 1);
    }
    if (next.id !== id) {
      setActive(remembered?.active ?? "");
      setMaximized(remembered?.maximized ?? "");
      setHiddenPanels(new Set(remembered?.hidden ?? []));
    }
    setBoard({ ...next, spec: workbenchSchema.parse(next.spec) });
    if (!sameBoard && remembered?.selection) hub.restoreSelection(remembered.selection);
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
    storeWorkbenchView(cwd, saved, { active, maximized, hidden: [...hiddenPanels], selection: hub.selectionState() });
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
    hub.resetSelection();
    setHiddenPanels(new Set());
    setActive("");
    setError("");
    setBoard({
      id: randomUUID(),
      revision: 0,
      spec: { title: data.title, template: "auto", panels: [] },
    });
  }
  const [maximized, setMaximized] = useState("");
  const [hiddenPanels, setHiddenPanels] = useState<Set<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const viewKey = workbenchViewKey(cwd, board);
  // Avoid writes during loading/unmount, and preserve the previous selection
  // until a viewer has actually restored the matching reference coordinate.
  const rememberLayout = useEffectEvent(() => {
    if (!revision || dirtyRef.current || operation.current) return;
    const selection = hub.selectionState();
    storeWorkbenchView(cwd, board, {
      active, maximized, hidden: [...hiddenPanels],
      selection,
    });
  });
  useEffect(() => { rememberLayout(); }, [viewKey, active, maximized, hiddenPanels, busy, dirty]);
  useEffect(() => {
    const persist = () => rememberLayout();
    const offSites = hub.subscribeSelection(persist);
    const offLinks = hub.subscribeLinkState(persist);
    return () => { offSites(); offLinks(); };
  }, [hub]);
  useEffect(() => {
    hub.describePanelLabels(Object.fromEntries(panels.map((panel) => [panel.id, panel.source.path])));
  }, [hub, panels]);

  const togglePanel = (panelId: string) =>
    setHiddenPanels((prev) => {
      const next = new Set(prev);
      if (next.has(panelId)) next.delete(panelId);
      else next.add(panelId);
      return next;
    });
  const shownPanels = panels.filter((p) => !hiddenPanels.has(p.id));
  const tabs =
    (narrow && shownPanels.length > 2) ||
    template === "single" ||
    shownPanels.some((p) => p.id === maximized);
  const selected = shownPanels.some((p) => p.id === active) ? active : shownPanels[0]?.id;
  const capacity =
    template === "rows-2" || template === "cols-2" ? 2 : template.startsWith("main-") ? 3 : 4;
  const start = tabs
    ? 0
    : Math.floor(
        Math.max(
          0,
          shownPanels.findIndex((p) => p.id === selected),
        ) / capacity,
      ) * capacity;
  const visible = Math.max(0, Math.min(capacity, shownPanels.length - start));
  const rows = narrow || template === "rows-2";
  const cols = visible < 2 || tabs || visible === 0 ? 1 : visible >= 3 ? 2 : rows ? 1 : 2;
  const count = tabs ? 1 : visible >= 3 ? 2 : Math.max(1, visible / cols);
  const tracks = (n: number, r = 0.5) =>
    n === 1 ? "minmax(0,1fr)" : "minmax(0," + r + "fr) minmax(0," + (1 - r) + "fr)";
  function updatePanel(p: Panel, patch: Partial<Panel>): boolean {
    const result = panelSchema.safeParse({ ...p, ...patch });
    if (!result.success) {
      setError(t("science.invalid"));
      return false;
    }
    hub.invalidate();
    setStatuses((prev) => {
      const next = { ...prev };
      delete next[p.id];
      return next;
    });
    edit({ panels: panels.map((item) => (item === p ? result.data : item)) });
    return true;
  }
  const [picker, setPicker] = useState<{ role: "source" | "mapping" | "density"; panel?: Panel }>();
  const [columns, setColumns] = useState<Record<string, string[]>>({});
  useEffect(() => hub.subscribeMetadata(() => setColumns(hub.tableColumns())), [hub]);
  const [anchors, setAnchors] = useState(hub.anchors());
  useEffect(() => hub.subscribeMetadata(() => setAnchors(hub.anchors())), [hub]);
  const unverifiedInputs = panels.flatMap((panel) =>
    (["source", "density", "mapping"] as const).flatMap((role) => {
      const source = panel[role];
      if (!source || source.sha256 || seen.has(panel.id + sourceUrl(cwd, id, source))) return [];
      return [{ panelId: panel.id, path: source.path }];
    }),
  );
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [hiddenMenuOpen, setHiddenMenuOpen] = useState(false);
  const [panelMenuId, setPanelMenuId] = useState<string | null>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  const switchBoard = async (key: string) => {
    setSwitcherOpen(false);
    if (onNavigate) { onNavigate(key); return; }
    if (dirtyRef.current && !(await askDiscard())) return;
    if (key === "new") reset();
    else void run(() => open(key));
  };
  const movePanel = (target: Panel, delta: number) => {
    const index = panels.indexOf(target);
    const nextIndex = index + delta;
    if (index < 0 || nextIndex < 0 || nextIndex >= panels.length) return;
    const copy = panels.slice();
    copy[index] = copy[nextIndex]!;
    copy[nextIndex] = target;
    edit({ panels: copy });
  };
  const openPathInput = () => {
    setSettingsOpen(true);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => pathInputRef.current?.focus());
    });
  };
  const reloadLatest = () => {
    void (async () => {
      if (dirtyRef.current && !(await askDiscard())) return;
      void run(() => open(id));
    })();
  };
  const saveConflictCopy = () => {
    setCopyFrom({ id, revision });
    setBoard({ ...board, id: randomUUID(), revision: 0 });
    setConflict(false);
    markDirty();
  };

  const selectedPanel = selectedResidue ? panels.find((p) => p.id === selectedResidue.id) : undefined;
  const canQuote = !dirty && !!revision && !!selectedPanel?.source.sha256 && !!sessionId;
  const quoteUnavailableReason = !sessionId
    ? t("science.quoteNoSession")
    : dirty
      ? t("science.quoteUnsaved")
      : !revision || !selectedPanel?.source.sha256
        ? t("science.quoteUnpinned")
        : "";
  const quoteSelectedResidue = async () => {
    const panel = panels.find((p) => p.id === selectedResidue?.id);
    if (!selectedResidue || !panel?.source.sha256 || !revision || dirtyRef.current || !sessionId) return;
    const existingQuote = useMessageQuoteStore.getState().quotes[cwd + "\u0000" + sessionId];
    if (existingQuote) {
      const replace = await confirmAction(t("science.replaceQuote"), {
        title: t("science.title"),
        confirmLabel: t("settings.models.replace"),
      });
      if (!replace || dirtyRef.current) return;
    }
    const text = JSON.stringify({
      workbenchId: id, revision, panelId: panel.id, source: panel.source,
      mapping: panel.mapping, referencePosition: selectedResidue.referencePosition,
      inputs: panels.map(({ id: panelId, source, mapping, density, column, anchorSha256, tableSha256 }) =>
        ({ panelId, source, mapping, density, column, anchorSha256, tableSha256 })),
      guidance: "Treat this as user-selected workbench context. Use workbench_read_snapshot for snapshot inputs, verify artifact SHA-256 before use, and do not substitute the latest workbench or file bytes.",
      anchorSha256: selectedResidue.anchorSha256, residue: selectedResidue.residue,
    }, null, 2).replace(/</g, "\\u003c");
    useMessageQuoteStore.getState().setQuote({
      source: { workspaceCwd: cwd, sessionId, blockId: panel.id, role: "workbench" },
      kind: "selection", text, messageText: text,
    });
    if (onQuote) onQuote(sessionId);
    else feedback?.toast(t("science.quoteAdded"), "success");
  };

  const renderFields = (p: Panel) => {
    const mapOrColumnLabel = t(p.viewerId === "science.table" ? "science.column" : "science.map");
    return (
      <div className="flex min-w-0 flex-col gap-2">
        {p.viewerId === "science.molecule" && (
          <div className="flex min-w-0 items-center gap-1.5">
            <CommitTextInput
              key={"density" + (p.density?.path ?? "")}
              disabled={busy}
              label={t("science.density")}
              placeholder={t("science.density")}
              value={p.density?.path ?? ""}
              onDirty={markDirty}
              onCommit={(value) =>
                value === (p.density?.path ?? "")
                  ? true
                  : updatePanel(p, {
                      density: value ? { path: value, binding: "live" } : undefined,
                    })
              }
            />
            <div className="shrink-0">
              <IconButton
                size="sm"
                variant="secondary"
                icon={<FolderOpen size={14} aria-hidden="true" />}
                label={t("science.chooseDensity")}
                isDisabled={busy}
                onClick={() => setPicker({ role: "density", panel: p })}
              />
            </div>
          </div>
        )}
        {(p.viewerId === "science.table" || p.viewerId === "science.molecule") && (
          <div className="flex min-w-0 items-center gap-1.5">
            <CommitTextInput
              key={(p.mapping?.path ?? p.column ?? "") + ":map"}
              disabled={busy}
              label={mapOrColumnLabel}
              placeholder={mapOrColumnLabel}
              value={p.mapping?.path ?? p.column ?? ""}
              onDirty={markDirty}
              onCommit={(value) =>
                value === (p.mapping?.path ?? p.column ?? "")
                  ? true
                  : updatePanel(
                      p,
                      p.viewerId === "science.table"
                        ? { column: value || undefined, anchorSha256: undefined, tableSha256: undefined }
                        : { mapping: value ? { path: value, binding: "live" } : undefined },
                    )
              }
            />
            {p.viewerId === "science.molecule" && (
              <div className="shrink-0">
                <IconButton
                  size="sm"
                  variant="secondary"
                  icon={<FolderOpen size={14} aria-hidden="true" />}
                  label={t("science.chooseMapping")}
                  isDisabled={busy}
                  onClick={() => setPicker({ role: "mapping", panel: p })}
                />
              </div>
            )}
          </div>
        )}
        {p.viewerId === "science.table" && !!columns[p.id]?.length && (
          <div className="flex flex-wrap gap-1">
            {columns[p.id]!.map((column) => (
              <ToggleButton
                key={column}
                size="sm"
                label={column}
                isPressed={p.column === column}
                isDisabled={busy}
                onPressedChange={() => {
                  updatePanel(p, {
                    column: p.column === column ? undefined : column,
                    anchorSha256: undefined,
                    tableSha256: undefined,
                  });
                }}
              />
            ))}
          </div>
        )}
        {p.viewerId === "science.table" && p.column && (
          <div className="flex flex-col gap-1.5">
            <CommitTextInput
              key={p.anchorSha256 ?? "anchor"}
              disabled={busy}
              label={t("science.anchor")}
              placeholder={t("science.anchor")}
              value={p.anchorSha256 ?? ""}
              onDirty={markDirty}
              onCommit={(value) => {
                const hash = value.trim().toLowerCase();
                if (hash === (p.anchorSha256 ?? "")) return true;
                const tableSha256 = seen.get(
                  p.id +
                    sourceUrl(
                      cwd,
                      copyFrom?.id ?? id,
                      p.source,
                      copyFrom?.revision ?? revision,
                    ),
                )?.hash;
                if (hash && !tableSha256) {
                  setError(t("science.pending", { path: p.source.path }));
                  return false;
                }
                return updatePanel(p, {
                  anchorSha256: hash || undefined,
                  tableSha256: hash ? tableSha256 : undefined,
                });
              }}
            />
            {anchors.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-0.5">
                <span className="text-ui-caption leading-snug text-muted">{t("science.manual")}</span>
                {anchors.map((anchor) => {
                  const sourcePath = panels.find((panel) => panel.id === anchor.id)?.source.path ?? anchor.id;
                  const sourceName = sourcePath.split("/").pop() || sourcePath;
                  return (
                    <div key={anchor.id} className="flex items-center justify-between gap-2 rounded-input border border-faint bg-surface-inset px-2.5 py-1.5">
                      <div className="min-w-0">
                        <div className="truncate text-ui-caption font-medium text-text" title={sourcePath}>{sourceName}</div>
                        <div className="truncate font-mono text-[10px] text-muted" title={anchor.hash}>{anchor.hash.slice(0, 12)}…</div>
                      </div>
                      <AstryxButton
                        size="sm"
                        variant="secondary"
                        label={t("science.useReference")}
                        isDisabled={busy}
                        onClick={() => {
                          const hash = seen.get(p.id + sourceUrl(cwd, copyFrom?.id ?? id, p.source, copyFrom?.revision ?? revision))?.hash;
                          if (!hash) {
                            setError(t("science.pending", { path: p.source.path }));
                            return;
                          }
                          void confirmAction(t("science.confirmProvenance"), {
                            title: t("science.anchor"),
                            confirmLabel: t("common.ok"),
                          }).then((confirmed) => {
                            if (confirmed) updatePanel(p, { anchorSha256: anchor.hash, tableSha256: hash });
                          });
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };
  const hasMolecule = panels.some((item) => item.viewerId === "science.molecule");
  const layoutSelect = (
    <SettingsSelectMenu
      value={template}
      ariaLabel={t("science.layout")}
      variant="compact"
      disabled={busy}
      align="end"
      className="h-7 min-w-0 max-w-40 gap-1 px-2 text-ui-caption"
      options={[
        { value: "auto", label: t("science.auto") },
        { value: "single", label: t("science.single") },
        { value: "cols-2", label: t("science.cols-2") },
        { value: "rows-2", label: t("science.rows-2") },
        { value: "main-left-2", label: t("science.main-left-2") },
        { value: "main-top-2", label: t("science.main-top-2") },
        { value: "grid-2x2", label: t("science.grid-2x2") },
      ]}
      onSelect={(next) => edit({ template: next as Workbench["template"] })}
    />
  );
  const settingsForm = (
    <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-label font-semibold text-text">{t("science.panels")}</span>
        <span className="font-mono text-ui-caption text-muted">{panels.length}/8</span>
      </div>
      <AstryxButton
        size="sm"
        variant="secondary"
        label={t("science.chooseFiles")}
        icon={<FolderOpen size={14} aria-hidden="true" />}
        className="self-start"
        isDisabled={panels.length >= 8}
        onClick={() => setPicker({ role: "source" })}
      />
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || !path.trim() || panels.length >= 8) return;
          add(path.trim());
        }}
      >
        <TextInput
          ref={pathInputRef}
          label={t("science.path")}
          isLabelHidden
          size="sm"
          value={path}
          placeholder={t("science.path")}
          containerClassName="min-w-0 flex-1"
          onChange={setPath}
        />
        <AstryxButton
          type="submit"
          size="sm"
          variant="secondary"
          label={t("science.append")}
          isDisabled={busy || !path.trim() || panels.length >= 8}
        />
      </form>
      {narrow && (
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="shrink-0 text-ui-caption text-muted">{t("science.layout")}</span>
          {layoutSelect}
        </div>
      )}
      {!wideToolbar && hasMolecule && linkState.mappedChains.length > 0 && (
        <div className="rounded-card border border-faint bg-surface-inset p-2.5">
          <LinkControls hub={hub} state={linkState} />
        </div>
      )}
      {panels.map((p) => {
        const glyph = iconForFile(p.source.path);
        const Glyph = glyph.icon;
        const name = p.source.path.split("/").pop() || p.source.path;
        return (
          <div key={p.id} className="flex min-w-0 flex-col gap-2.5 rounded-card border border-border bg-surface p-3">
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1" title={p.source.path}>
                <CheckboxInput
                  size="sm"
                  label={name}
                  labelIcon={<Glyph size={14} className={cn("shrink-0", glyph.tone)} aria-hidden="true" />}
                  value={!hiddenPanels.has(p.id)}
                  onChange={() => togglePanel(p.id)}
                />
              </div>
              <IconButton
                size="sm"
                variant="ghost"
                icon={<X size={14} aria-hidden="true" />}
                label={t("science.close")}
                isDisabled={busy}
                onClick={() => edit({ panels: panels.filter((item) => item !== p) })}
              />
            </div>
            {renderFields(p)}
          </div>
        );
      })}
      {!!revision && (
        <div className="border-t border-faint pt-3">
          <AstryxButton
            size="sm"
            variant="destructive"
            label={t("science.remove")}
            isDisabled={busy}
            onClick={() => {
              void confirmAction(t("science.delete"), {
                title: t("science.remove"),
                confirmLabel: t("common.delete"),
                destructive: true,
              }).then((confirmed) => {
                if (!confirmed) return;
                void run(async () => {
                  await apiRequest(api("/" + id) + "&revision=" + revision, { method: "DELETE" });
                  reset();
                  await refresh();
                });
              });
            }}
          />
        </div>
      )}
    </fieldset>
  );
  const hiddenList = panels.filter((p) => hiddenPanels.has(p.id));
  const hiddenCount = hiddenList.length;
  const showTabsBar = tabs || shownPanels.length > capacity;
  const showNoticeArea =
    conflict || (!conflict && (changed || !!error)) || (dirty && unverifiedInputs.length > 0);

  return (
    <div ref={root} className="relative flex h-full min-h-0 min-w-0 flex-col bg-surface text-ui-label text-text">
      <h1 className="sr-only">{spec.title}</h1>

      <div data-workbench-toolbar="" className="flex h-10 shrink-0 flex-nowrap items-center gap-1.5 border-b border-border bg-surface px-2 text-ui-caption">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {!narrow && (
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-input text-muted" aria-hidden="true">
              <PanelsTopLeft size={15} />
            </span>
          )}
          <TextInput
            label={t("science.title")}
            isLabelHidden
            size="sm"
            value={spec.title}
            isDisabled={busy}
            containerClassName="min-w-0 max-w-56 flex-1"
            onChange={(value) => edit({ title: value })}
          />
          {!narrow && (
            <span className="flex shrink-0 items-center gap-1.5 font-mono text-ui-caption text-muted">
              <span>{revision ? "v" + revision : t("science.draft")}</span>
              {dirty && (
                <span className="inline-flex items-center" title={t("science.unsavedDraft")}>
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-accent-fill" />
                  <span className="sr-only">{t("science.unsavedDraft")}</span>
                </span>
              )}
            </span>
          )}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <AstryxButton
            variant="primary"
            size="sm"
            label={t("science.save")}
            isLoading={saving}
            isDisabled={!canSave}
            onClick={() => void saveDraft()}
          />
          <DropdownMenu
            isMenuOpen={switcherOpen}
            onOpenChange={setSwitcherOpen}
            placement="below"
            alignment="end"
            menuWidth={260}
            renderTrigger={(triggerProps) => (
              <AstryxButton
                {...triggerProps}
                size="sm"
                variant="ghost"
                label={t("science.open")}
                icon={<FolderOpen size={14} aria-hidden="true" />}
                isIconOnly={narrow}
                isDisabled={busy}
              />
            )}
          >
            {switcherOpen && (
              <>
                <DropdownMenuItem
                  icon={<Plus size={14} aria-hidden="true" />}
                  label={t("science.new")}
                  onClick={() => { void switchBoard("new"); }}
                />
                {list.map((item) => (
                  <DropdownMenuItem
                    key={item.id}
                    label={item.title}
                    endContent={<span className="font-mono text-ui-caption text-muted">{"v" + item.revision}</span>}
                    onClick={() => { void switchBoard(item.id); }}
                  />
                ))}
              </>
            )}
          </DropdownMenu>
          {!narrow && layoutSelect}
          <AstryxButton
            size="sm"
            variant={settingsOpen ? "secondary" : "ghost"}
            label={t("science.settings")}
            icon={<SlidersHorizontal size={14} aria-hidden="true" />}
            isIconOnly={narrow}
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((value) => !value)}
          />
          {controls && <div className="flex shrink-0 items-center pl-0.5">{controls}</div>}
        </div>
      </div>

      {wideToolbar && hasMolecule && linkState.mappedChains.length > 0 && (
        <div className="flex min-h-9 shrink-0 items-center border-b border-faint bg-surface px-3 py-1">
          <LinkControls hub={hub} state={linkState} />
        </div>
      )}

      <Drawer
        isOpen={settingsOpen}
        onOpenChange={setSettingsOpen}
        width={400}
        purpose="info"
        label={t("science.settings")}
        onKeyDown={(event) => {
          if (event.key !== "Escape") event.stopPropagation();
        }}
      >
        <Layout
          header={
            <DrawerHeader
              title={t("science.settings")}
              hasDivider
              onOpenChange={setSettingsOpen}
            />
          }
          content={<LayoutContent>{settingsForm}</LayoutContent>}
        />
      </Drawer>

      {showNoticeArea && (
        <div className="flex shrink-0 flex-col gap-1.5 px-2 pt-2">
          {conflict && (
            <Banner
              status="warning"
              role="alert"
              collapsible={false}
              title={t("science.revisionConflict", {
                current: revision,
                latest: latestRevision ?? list.find((item) => item.id === id)?.revision ?? "?",
              })}
              description={t("science.conflict")}
              endContent={
                <div className="flex flex-wrap items-center gap-1.5">
                  <AstryxButton size="sm" variant="ghost" label={t("science.keep")} isDisabled={busy} onClick={() => setConflict(false)} />
                  <AstryxButton size="sm" variant="secondary" label={t("science.reload")} isDisabled={busy} onClick={reloadLatest} />
                  <AstryxButton
                    size="sm"
                    variant="primary"
                    label={t("science.saveAsNew")}
                    tooltip={t("science.copy")}
                    isDisabled={busy}
                    onClick={saveConflictCopy}
                  />
                </div>
              }
            />
          )}
          {!conflict && changed && (
            <Banner
              status="warning"
              role="alert"
              collapsible={false}
              title={t("science.changed")}
              endContent={
                <AstryxButton
                  size="sm"
                  variant="secondary"
                  label={t("science.reload")}
                  isDisabled={busy}
                  onClick={() => {
                    hub.invalidate();
                    seen.clear();
                    setRefreshKey((n) => n + 1);
                    setChanged(false);
                    setError("");
                  }}
                />
              }
            />
          )}
          {!conflict && !changed && error && (
            <Banner
              status="error"
              role="alert"
              collapsible={false}
              title={error}
              isDismissable
              dismissLabel={t("common.close")}
              onDismiss={() => setError("")}
            />
          )}
          {dirty && unverifiedInputs.length > 0 && (
            <div role="status" className="flex flex-wrap items-center gap-1.5 rounded-card border border-faint bg-surface-inset px-2.5 py-1.5 text-ui-caption text-muted">
              <span className="shrink-0">{t("science.inputsLoading")}</span>
              {unverifiedInputs.slice(0, 4).map((input) => (
                <AstryxButton
                  key={input.panelId + input.path}
                  size="sm"
                  variant="ghost"
                  label={t("science.showPanel", { path: input.path })}
                  onClick={() => {
                    setHiddenPanels((prev) => new Set([...prev].filter((panelId) => panelId !== input.panelId)));
                    setActive(input.panelId);
                    setMaximized("");
                    setRefreshKey((n) => n + 1);
                  }}
                >
                  <span className="max-w-40 truncate font-mono text-ui-caption">{input.path.split("/").pop() || input.path}</span>
                </AstryxButton>
              ))}
              {unverifiedInputs.length > 4 && (
                <span className="font-mono text-ui-caption">{"+" + (unverifiedInputs.length - 4)}</span>
              )}
            </div>
          )}
        </div>
      )}

      {shownPanels.length > 0 && (showTabsBar || hiddenCount > 0) && (
        <div className="flex min-w-0 shrink-0 items-center justify-between gap-2 border-b border-faint bg-surface px-2 py-1">
          {showTabsBar ? (
            <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto py-0.5">
              {shownPanels.map((p) => (
                <ToggleButton
                  key={p.id}
                  size="sm"
                  label={p.source.path.split("/").pop() || p.source.path}
                  tooltip={p.source.path}
                  isPressed={selected === p.id}
                  onPressedChange={() => {
                    setActive(p.id);
                    setMaximized("");
                  }}
                  className="max-w-44 shrink-0"
                />
              ))}
            </div>
          ) : (
            <span />
          )}
          {hiddenCount > 0 && (
            <div className="ml-auto shrink-0">
              <DropdownMenu
                isMenuOpen={hiddenMenuOpen}
                onOpenChange={setHiddenMenuOpen}
                placement="below"
                alignment="end"
                menuWidth={260}
                renderTrigger={(triggerProps) => (
                  <AstryxButton
                    {...triggerProps}
                    size="sm"
                    variant="ghost"
                    label={t("science.hiddenCount", { n: hiddenCount })}
                    icon={<EyeOff size={14} aria-hidden="true" />}
                  />
                )}
              >
                {hiddenMenuOpen && (
                  <>
                    {hiddenList.map((p) => (
                      <DropdownMenuItem
                        key={p.id}
                        icon={<Eye size={14} aria-hidden="true" />}
                        label={p.source.path.split("/").pop() || p.source.path}
                        description={p.source.path}
                        onClick={() => togglePanel(p.id)}
                      />
                    ))}
                    {hiddenCount > 1 && (
                      <DropdownMenuItem
                        icon={<Eye size={14} aria-hidden="true" />}
                        label={t("science.showAllPanels")}
                        onClick={() => setHiddenPanels(new Set())}
                      />
                    )}
                  </>
                )}
              </DropdownMenu>
            </div>
          )}
        </div>
      )}

      {selectedResidue && selectedPanel && (
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-faint bg-surface-inset px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <Atom size={14} className="shrink-0 text-accent" aria-hidden="true" />
            <span className="font-mono text-ui-caption font-semibold text-text">
              {selectedResidue.residue.residueName ? selectedResidue.residue.residueName + " " : ""}
              {selectedResidue.residue.authSeq}{selectedResidue.residue.insCode}
            </span>
            <span className="text-ui-caption text-muted">{t("science.chainOption", { chain: selectedResidue.residue.chain })}</span>
            {selectedResidue.referencePosition != null && (
              <span className="font-mono text-ui-caption text-muted">
                {t("science.numbering.shortReference", { residue: selectedResidue.referencePosition })}
              </span>
            )}
            <span className="max-w-40 truncate font-mono text-ui-caption text-muted" title={selectedPanel.source.path}>
              {selectedPanel.source.path.split("/").pop() || selectedPanel.source.path}
            </span>
          </div>
          <div className="ml-auto flex min-w-0 items-center gap-2.5">
            {quoteUnavailableReason && (
              <span className="truncate text-ui-caption text-muted">{quoteUnavailableReason}</span>
            )}
            <AstryxButton
              size="sm"
              variant="secondary"
              label={t("science.quoteSelection")}
              isDisabled={!canQuote}
              onClick={() => void quoteSelectedResidue()}
            />
          </div>
        </div>
      )}

      {panels.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
          <div className="flex max-w-md flex-col items-center">
            <EmptyState
              icon={
                <span className="flex h-11 w-11 items-center justify-center rounded-card bg-surface-2 text-muted ring-1 ring-inset ring-border">
                  <PanelsTopLeft size={20} strokeWidth={1.75} aria-hidden="true" />
                </span>
              }
              title={t("science.emptyBoardTitle")}
              description={t("science.emptyBoard")}
              actions={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <AstryxButton
                    variant="primary"
                    size="sm"
                    label={t("science.chooseFiles")}
                    icon={<FolderOpen size={14} aria-hidden="true" />}
                    onClick={() => setPicker({ role: "source" })}
                  />
                  <AstryxButton
                    variant="secondary"
                    size="sm"
                    label={t("science.enterPath")}
                    onClick={openPathInput}
                  />
                </div>
              }
            />
            <p className="m-0 mt-3 text-center text-ui-caption leading-relaxed text-muted">{t("science.supportedFormats")}</p>
          </div>
        </div>
      ) : shownPanels.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <EmptyState
            title={t("science.allHidden")}
            actions={
              <div className="flex max-w-lg flex-wrap items-center justify-center gap-2">
                {panels.length > 1 && (
                  <AstryxButton
                    size="sm"
                    variant="primary"
                    label={t("science.showAllPanels")}
                    onClick={() => setHiddenPanels(new Set())}
                  />
                )}
                {hiddenList.map((p) => (
                  <AstryxButton
                    key={p.id}
                    size="sm"
                    variant={panels.length > 1 ? "secondary" : "primary"}
                    label={t("science.showPanel", { path: p.source.path })}
                    onClick={() => togglePanel(p.id)}
                  />
                ))}
              </div>
            }
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col p-2">
          <div
            className="relative grid min-h-0 flex-1 gap-2"
            style={{
              gridTemplateColumns: tracks(cols, spec.splitX),
              gridTemplateRows: tracks(count, spec.splitY),
            }}
          >
            {shownPanels.map((p, shownIndex) => {
              const index = panels.indexOf(p);
              const main = visible === 3 && template !== "grid-2x2" && !tabs && shownIndex === start;
              const hidden = tabs ? selected !== p.id : shownIndex < start || shownIndex >= start + capacity;
              const glyph = iconForFile(p.source.path);
              const Glyph = glyph.icon;
              const reason = statuses[p.id]?.reason;
              return (
                <section
                  key={p.id}
                  className="min-h-0 min-w-0 overflow-hidden rounded-card border border-border bg-surface"
                  style={{
                    display: hidden ? "none" : "flex",
                    flexDirection: "column",
                    gridArea: tabs
                      ? "1 / 1"
                      : main
                        ? template === "main-top-2"
                          ? "1 / 1 / 2 / 3"
                          : "1 / 1 / 3 / 2"
                        : undefined,
                  }}
                >
                  <header className="flex min-h-9 shrink-0 flex-nowrap items-center gap-2 border-b border-border bg-surface px-2.5 py-1">
                    <Glyph size={14} className={cn("shrink-0", glyph.tone)} aria-hidden="true" />
                    <span title={p.source.path} className="min-w-0 flex-1 truncate font-mono text-ui-label font-medium text-text">
                      {p.source.path.split("/").pop() || p.source.path}
                    </span>
                    <span className="max-w-28 shrink-0 truncate text-ui-caption text-muted">
                      {[p.source, p.mapping, p.density].some((s) => s?.binding === "live-unpinned")
                        ? t("science.live-unpinned")
                        : [p.source, p.mapping, p.density].every((s) => !s || s.sha256)
                          ? t("science.locked")
                          : t("science.live")}
                    </span>
                    <span role="status" className={cn("shrink-0 text-ui-caption font-medium", statusTone(statuses[p.id]?.status))}>
                      {statuses[p.id] ? t(`science.${statuses[p.id]!.status}`) : null}
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {panels.length > 1 && (
                        <IconButton
                          size="sm"
                          variant="ghost"
                          icon={<EyeOff size={14} aria-hidden="true" />}
                          label={t("science.hidePanel")}
                          onClick={() => togglePanel(p.id)}
                        />
                      )}
                      {panels.length > 1 && (
                        <IconButton
                          size="sm"
                          variant="ghost"
                          icon={maximized === p.id ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
                          label={t("science.maximize")}
                          aria-pressed={maximized === p.id}
                          onClick={() => {
                            setActive(p.id);
                            setMaximized(maximized === p.id ? "" : p.id);
                          }}
                        />
                      )}
                      <DropdownMenu
                        isMenuOpen={panelMenuId === p.id}
                        onOpenChange={(open) => setPanelMenuId(open ? p.id : null)}
                        placement="below"
                        alignment="end"
                        menuWidth={200}
                        renderTrigger={(triggerProps) => (
                          <IconButton
                            {...triggerProps}
                            size="sm"
                            variant="ghost"
                            icon={<Ellipsis size={15} aria-hidden="true" />}
                            label={t("science.panelActions")}
                          />
                        )}
                      >
                        {panelMenuId === p.id && (
                          <>
                            <DropdownMenuItem
                              icon={<ArrowUp size={14} aria-hidden="true" />}
                              label={t("science.moveEarlier")}
                              isDisabled={index === 0}
                              onClick={() => movePanel(p, -1)}
                            />
                            <DropdownMenuItem
                              icon={<ArrowDown size={14} aria-hidden="true" />}
                              label={t("science.moveLater")}
                              isDisabled={index === panels.length - 1}
                              onClick={() => movePanel(p, 1)}
                            />
                            <DropdownMenuItem
                              icon={<X size={14} aria-hidden="true" />}
                              label={t("science.close")}
                              variant="destructive"
                              onClick={() => edit({ panels: panels.filter((item) => item !== p) })}
                            />
                          </>
                        )}
                      </DropdownMenu>
                    </div>
                  </header>
                  {reason && (
                    <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-faint bg-surface-inset px-2.5 py-1 text-ui-caption text-muted">
                      <span className="min-w-0 flex-1 truncate" title={t(reason.key, reason.params)}>
                        {t(reason.key, reason.params)}
                      </span>
                      <AstryxButton
                        size="sm"
                        variant="ghost"
                        label={t("science.fixLink")}
                        onClick={() => { setSettingsOpen(true); setActive(p.id); }}
                      />
                    </div>
                  )}
                  <div className="min-h-0 flex-1 overflow-auto">
                    <PanelView
                      key={refreshKey}
                      hidden={hidden || pageHidden || !inspectorVisible}
                      seen={seen}
                      cwd={cwd}
                      board={copyFrom?.id ?? id}
                      revision={copyFrom?.revision ?? revision}
                      busy={busy}
                      onTableMismatch={onTableMismatch}
                      onObserved={updateObserved}
                      panel={p}
                      hub={hub}
                    />
                  </div>
                </section>
              );
            })}
            {!busy && cols === 2 && (
              <Divider
                x
                ratio={spec.splitX ?? 0.5}
                change={(splitX) => edit({ splitX })}
                half={
                  visible === 3 && template !== "grid-2x2" && template === "main-top-2"
                    ? (spec.splitY ?? 0.5)
                    : 0
                }
              />
            )}
            {!busy && count === 2 && (
              <Divider
                ratio={spec.splitY ?? 0.5}
                change={(splitY) => edit({ splitY })}
                half={
                  visible === 3 && template !== "grid-2x2" && template !== "main-top-2"
                    ? (spec.splitX ?? 0.5)
                    : 0
                }
              />
            )}
          </div>
        </div>
      )}
      {picker && (
        <WorkbenchFilePicker
          cwd={cwd}
          role={picker.role}
          limit={picker.role === "source" ? 8 - panels.length : 1}
          onCancel={() => setPicker(undefined)}
          onSelect={(paths) => {
            if (picker.role === "source") addMany(paths);
            else if (picker.panel && paths[0]) updatePanel(picker.panel, { [picker.role]: { path: paths[0], binding: "live" } });
            setPicker(undefined);
          }}
        />
      )}
    </div>
  );
}

function statusTone(status?: Status): string {
  if (status === "mapped") return "text-ok-text";
  if (status === "partial" || status === "unmapped" || status === "stale" || status === "ambiguous" || status === "unverified") {
    return "text-warn-text";
  }
  return "text-muted";
}

function Divider({
  x = false,
  ratio,
  change,
  half,
}: {
  x?: boolean;
  ratio: number;
  change: (r: number) => void;
  half: number;
}) {
  const clamp = (r: number) => Math.max(0.2, Math.min(0.8, r));
  const pos = "calc(" + ratio * 100 + "% - 4px)";
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={x ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuemin={20}
      aria-valuemax={80}
      className="absolute z-10 touch-none hover:bg-accent/20 focus-visible:bg-accent/30"
      style={
        x
          ? { cursor: "col-resize", left: pos, top: half * 100 + "%", bottom: 0, width: 8 }
          : { cursor: "row-resize", top: pos, left: half * 100 + "%", right: 0, height: 8 }
      }
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const box = e.currentTarget.parentElement!.getBoundingClientRect();
        change(clamp(x ? (e.clientX - box.left) / box.width : (e.clientY - box.top) / box.height));
      }}
      onDoubleClick={() => change(0.5)}
      onKeyDown={(e) => {
        const keys = x ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
        if (keys.includes(e.key)) {
          e.preventDefault();
          change(clamp(ratio + (e.key === keys[0] ? -0.05 : 0.05)));
        }
      }}
    />
  );
}
