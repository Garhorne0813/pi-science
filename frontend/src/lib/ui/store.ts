import type { SettingsSection } from "../settings/settings-sections";
/** UI Store — theme, locale, sidebar, inspector state.
 *  Ported from open-science's useUiStore. */

import { create } from "zustand";
import type { Inspector } from "../../types/thread";
import i18n from "../../i18n";
import { detectInitialLocale, detectSystemLocale, resolveLocale } from "../../i18n/config";
import type { WorkspaceReference } from "../files";

export type ThemeChoice = "light" | "dark" | "system";

interface UiState {
  theme: ThemeChoice;
  setTheme: (t: ThemeChoice) => void;
  locale: string;
  setLocale: (l: string) => void;
  contextPanelCollapsed: boolean;
  sidebarWidth: number;
  sidebarFileBrowserHeight: number;
  setContextPanelCollapsed: (c: boolean) => void;
  setSidebarWidth: (w: number) => void;
  setSidebarFileBrowserHeight: (height: number) => void;
  /** Which side of the conversation the preview occupies on desktop. */
  previewPaneSide: "left" | "right";
  setPreviewPaneSide: (side: "left" | "right") => void;
  /** Which side of a file preview contains the workspace file tree. */
  previewFileTreeSide: "left" | "right";
  setPreviewFileTreeSide: (side: "left" | "right") => void;
  inspectorOpen: boolean;
  inspectorWidth: number;
  /** Preview share of the desktop viewport. Pixel width remains in state for
   *  rendering and accessibility, while this ratio makes the split responsive
   *  when moving the window between displays. */
  inspectorRatio: number;
  inspectorMaximized: boolean;
  /** Whether the workspace file tree is visible inside the preview pane. */
  fileTreeOpen: boolean;
  /** Width of the file-tree column when it shares the preview pane with a file. */
  previewFileTreeWidth: number;
  inspectorData: Inspector | null;
  inspectorTabs: InspectorTab[];
  activeInspectorTabId: string | null;
  openInspector: (data: Inspector) => void;
  /** Toggle just the pane visibility, leaving any inspector data untouched
   *  (used by the todo auto-open behaviour). */
  setInspectorOpen: (open: boolean) => void;
  closeInspector: () => void;
  setInspectorVisible: (visible: boolean) => void;
  activateInspectorTab: (id: string) => void;
  closeInspectorTab: (id: string) => void;
  closeOtherInspectorTabs: (id: string) => void;
  closeUnpinnedInspectorTabs: () => void;
  closeAllInspectorTabs: () => void;
  toggleInspectorTabPin: (id: string) => void;
  inspectorEdits: Record<string, InspectorEdit>;
  setInspectorEdit: (id: string, edit: InspectorEdit | null) => void;
  inspectorCloseRequest: InspectorCloseRequest | null;
  resolveInspectorClose: (action: "save" | "discard" | "cancel") => Promise<void>;
  setInspectorWidth: (w: number) => void;
  setInspectorRatio: (ratio: number) => void;
  setInspectorMaximized: (m: boolean) => void;
  setFileTreeOpen: (open: boolean) => void;
  setPreviewFileTreeWidth: (width: number) => void;
  workspaceReferences: WorkspaceReference[];
  addWorkspaceReference: (reference: WorkspaceReference) => void;
  removeWorkspaceReference: (cwd: string, path: string, conversationKey?: string | null) => void;
  clearWorkspaceReferences: (cwd: string, conversationKey?: string | null) => void;
  moveWorkspaceReferences: (cwd: string, from: string, to: string) => void;
  fileTreeReveal: FileTreeRevealRequest | null;
  revealInFileTree: (cwd: string, path: string) => void;
  clearFileTreeReveal: (id: number) => void;
  settingsOpen: boolean;
  /** Snapshot of the workspace cwd taken when the dialog opened; the dialog
   *  must not follow route changes while it is open (e.g. browser back). */
  settingsScope: string | null;
  settingsSection: SettingsSection;
  settingsMobileMenuOpen: boolean;
  setSettingsMobileMenuOpen: (open: boolean) => void;
  setSettingsSection: (section: SettingsSection) => void;
  openSettings: (scope: string | null, section?: SettingsSection) => void;
  closeSettings: () => void;
  /** True while the preview divider is being dragged. Never persisted — it is
   *  transient interaction state used for drag feedback only. */
  inspectorResizing: boolean;
  setInspectorResizing: (r: boolean) => void;
}

export interface FileTreeRevealRequest {
  id: number;
  cwd: string;
  path: string;
}

let fileTreeRevealSequence = 0;

export interface InspectorTab {
  id: string;
  data: Inspector;
  pinned?: boolean;
}

interface InspectorEdit {
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  save: () => Promise<boolean>;
}

interface InspectorCloseRequest {
  ids: string[];
  hide: boolean;
  saving?: boolean;
  failed?: boolean;
}

/** A stable identity lets repeated opens focus the existing tab. */
export function inspectorTabId(data: Inspector): string {
  switch (data.variant) {
    case "file":
      return JSON.stringify([data.variant, data.cwd ?? "", data.root ?? "", data.path, data.sha256 ?? ""]);
    case "notebook-file":
      return JSON.stringify([data.variant, data.cwd ?? "", data.root ?? "", data.path]);
    case "pdf":
      return JSON.stringify([data.variant, data.path ?? data.filename ?? ""]);
    case "artifact":
      return JSON.stringify([data.variant, data.filename]);
    case "notebook":
      return JSON.stringify([data.variant, data.notebookId]);
    case "notebook-panel":
      return data.variant;
  }
}

/** The concrete scheme the OS currently reports; light when the API is
 *  unavailable (jsdom, old browsers). */
export function resolveSystemTheme(): "light" | "dark" {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function subscribeSystemTheme(onChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  if (typeof media.addEventListener === "function") {
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }
  media.addListener(onChange);
  return () => media.removeListener(onChange);
}

// Attached once per app lifetime so the document also follows the OS when
// rendered outside the provider (for example, while an app route loads).
let themeListenerAttached = false;
function attachThemeListener() {
  if (themeListenerAttached || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  themeListenerAttached = true;
  subscribeSystemTheme(() => {
    if (useUiStore.getState().theme === "system") {
      document.documentElement.setAttribute("data-theme", resolveSystemTheme());
    }
  });
}

/** Apply a theme choice to the document. "system" tracks the OS scheme
 *  (including live updates); light/dark are applied verbatim. */
export function applyTheme(theme: ThemeChoice) {
  if (theme === "system") {
    attachThemeListener();
    document.documentElement.setAttribute("data-theme", resolveSystemTheme());
  } else {
    document.documentElement.setAttribute("data-theme", theme);
  }
}

// Attached once per app lifetime; no-ops unless the store is in system mode.
let localeListenerAttached = false;
function attachLocaleListener() {
  if (localeListenerAttached || typeof window === "undefined") return;
  localeListenerAttached = true;
  window.addEventListener("languagechange", () => {
    if (useUiStore.getState().locale !== "system") return;
    const locale = detectSystemLocale();
    void i18n.changeLanguage(locale);
    if (typeof document !== "undefined") document.documentElement.lang = locale;
  });
}

function loadFromStorage<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const stored = window.localStorage.getItem(`pi-science.${key}`);
    return stored ? JSON.parse(stored) : fallback;
  } catch {
    return fallback;
  }
}

function saveToStorage(key: string, value: unknown) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`pi-science.${key}`, JSON.stringify(value));
  } catch {
    // ignore
  }
}

const DEFAULT_INSPECTOR_RATIO = 0.42;
const initialViewportWidth = typeof window === "undefined" ? 1000 : window.innerWidth;
const storedInspectorRatio = loadFromStorage<unknown>("inspector.ratio", null);
const initialInspectorRatio = typeof storedInspectorRatio === "number"
  && Number.isFinite(storedInspectorRatio)
  && storedInspectorRatio > 0
  && storedInspectorRatio <= 0.7
  ? storedInspectorRatio
  : DEFAULT_INSPECTOR_RATIO;
const initialInspectorWidth = Math.max(280, Math.round(initialViewportWidth * initialInspectorRatio));

function removeInspectorTabs(state: UiState, request: InspectorCloseRequest): Partial<UiState> {
  const ids = new Set(request.ids);
  const inspectorTabs = state.inspectorTabs.filter((tab) => !ids.has(tab.id));
  const inspectorEdits = Object.fromEntries(Object.entries(state.inspectorEdits).filter(([id]) => !ids.has(id)));
  const changes = { inspectorTabs, inspectorEdits, inspectorCloseRequest: null };
  if (inspectorTabs.length === 0) {
    return {
      ...changes,
      inspectorOpen: !request.hide && state.inspectorOpen && state.fileTreeOpen,
      inspectorMaximized: false,
      inspectorData: null,
      activeInspectorTabId: null,
    };
  }
  if (state.activeInspectorTabId && !ids.has(state.activeInspectorTabId)) return changes;
  const index = state.inspectorTabs.findIndex((tab) => tab.id === state.activeInspectorTabId);
  const nextTab = state.inspectorTabs.slice(index + 1).find((tab) => !ids.has(tab.id)) ?? inspectorTabs.at(-1)!;
  return { ...changes, inspectorData: nextTab.data, activeInspectorTabId: nextTab.id };
}

function requestInspectorClose(state: UiState, ids: string[], hide = false): Partial<UiState> {
  const pending = state.inspectorCloseRequest;
  if (pending?.saving || (pending && !hide) || (!ids.length && !hide)) return state;
  if (pending?.hide && ids.length === pending.ids.length && ids.every((id) => pending.ids.includes(id))) return state;
  const request = { ids, hide, failed: pending?.failed };
  if (ids.some((id) => state.inspectorEdits[id]?.dirty || state.inspectorEdits[id]?.saving)) {
    return { inspectorCloseRequest: request };
  }
  return removeInspectorTabs(state, request);
}

export const useUiStore = create<UiState>((set, get) => ({
  theme: loadFromStorage<ThemeChoice>("theme", "light"),
  setTheme: (t) => {
    saveToStorage("theme", t);
    applyTheme(t);
    set({ theme: t });
  },

  locale: loadFromStorage<string | null>("locale", null) ?? detectInitialLocale(),
  setLocale: (l) => {
    if (l === "system") {
      saveToStorage("locale", "system");
      attachLocaleListener();
      const locale = detectSystemLocale();
      void i18n.changeLanguage(locale);
      if (typeof document !== "undefined") document.documentElement.lang = locale;
      set({ locale: "system" });
      return;
    }
    const locale = resolveLocale(l);
    saveToStorage("locale", locale);
    void i18n.changeLanguage(locale);
    if (typeof document !== "undefined") document.documentElement.lang = locale;
    set({ locale });
  },

  contextPanelCollapsed: loadFromStorage("sidebar.collapsed", false),
  sidebarWidth: loadFromStorage("sidebar.width", 240),
  sidebarFileBrowserHeight: loadFromStorage("sidebar.fileBrowserHeight", 288),
  setContextPanelCollapsed: (c) => {
    saveToStorage("sidebar.collapsed", c);
    set({ contextPanelCollapsed: c });
  },
  setSidebarWidth: (w) => {
    saveToStorage("sidebar.width", w);
    set({ sidebarWidth: w });
  },
  setSidebarFileBrowserHeight: (height) => {
    saveToStorage("sidebar.fileBrowserHeight", height);
    set({ sidebarFileBrowserHeight: height });
  },

  previewPaneSide: loadFromStorage<"left" | "right">("layout.previewPaneSide", "right"),
  setPreviewPaneSide: (side) => {
    saveToStorage("layout.previewPaneSide", side);
    set({ previewPaneSide: side });
  },
  previewFileTreeSide: loadFromStorage<"left" | "right">("layout.previewFileTreeSide", "left"),
  setPreviewFileTreeSide: (side) => {
    saveToStorage("layout.previewFileTreeSide", side);
    set({ previewFileTreeSide: side });
  },

  inspectorOpen: false,
  inspectorWidth: initialInspectorWidth,
  inspectorRatio: initialInspectorRatio,
  inspectorMaximized: false,
  fileTreeOpen: false,
  previewFileTreeWidth: loadFromStorage("inspector.fileTreeWidth", 232),
  inspectorData: null,
  inspectorTabs: [],
  activeInspectorTabId: null,
  openInspector: (data) => set((state) => {
    const id = inspectorTabId(data);
    const currentTabs = state.inspectorTabs;
    const existing = currentTabs.findIndex((tab) => tab.id === id);
    const nextData = existing !== -1 && (state.inspectorEdits[id]?.dirty || state.inspectorEdits[id]?.saving) ? currentTabs[existing].data : data;
    const inspectorTabs = existing === -1
      ? [...currentTabs, { id, data }]
      : currentTabs.map((tab, index) => index === existing ? { ...tab, data: nextData } : tab);
    return {
      inspectorOpen: true,
      inspectorData: nextData,
      inspectorTabs,
      activeInspectorTabId: id,
    };
  }),
  setInspectorOpen: (open) => set({ inspectorOpen: open }),
  closeInspector: () => set((state) => requestInspectorClose(state, state.inspectorTabs.map((tab) => tab.id), true)),
  setInspectorVisible: (visible) => set((state) => {
    if (!visible) return { inspectorOpen: false, inspectorMaximized: false };
    if ((state.inspectorTabs.length === 0 || !state.activeInspectorTabId) && !state.fileTreeOpen) return state;
    const active = state.inspectorTabs.find((tab) => tab.id === state.activeInspectorTabId);
    return {
      inspectorOpen: true,
      inspectorData: active?.data ?? state.inspectorData,
    };
  }),
  activateInspectorTab: (id) => set((state) => {
    const tab = state.inspectorTabs.find((item) => item.id === id);
    if (!tab) return state;
    return { inspectorOpen: true, inspectorData: tab.data, activeInspectorTabId: id };
  }),
  closeInspectorTab: (id) => set((state) => requestInspectorClose(state, state.inspectorTabs.filter((tab) => tab.id === id).map((tab) => tab.id))),
  closeOtherInspectorTabs: (id) => set((state) => state.inspectorTabs.some((tab) => tab.id === id)
    ? requestInspectorClose(state, state.inspectorTabs.filter((tab) => tab.id !== id && !tab.pinned).map((tab) => tab.id))
    : state),
  closeUnpinnedInspectorTabs: () => set((state) => requestInspectorClose(state, state.inspectorTabs.filter((tab) => !tab.pinned).map((tab) => tab.id))),
  closeAllInspectorTabs: () => set((state) => requestInspectorClose(state, state.inspectorTabs.map((tab) => tab.id))),
  toggleInspectorTabPin: (id) => set((state) => {
    const tab = state.inspectorTabs.find((item) => item.id === id);
    if (!tab) return state;
    const tabs = state.inspectorTabs.filter((item) => item.id !== id);
    const boundary = tabs.findIndex((item) => !item.pinned);
    tabs.splice(boundary === -1 ? tabs.length : boundary, 0, { ...tab, pinned: !tab.pinned });
    return { inspectorTabs: tabs };
  }),
  inspectorEdits: {},
  setInspectorEdit: (id, edit) => set((state) => {
    if (edit ? !state.inspectorTabs.some((tab) => tab.id === id) : !state.inspectorEdits[id]) return state;
    const inspectorEdits = { ...state.inspectorEdits };
    if (edit) inspectorEdits[id] = edit;
    else delete inspectorEdits[id];
    return { inspectorEdits };
  }),
  inspectorCloseRequest: null,
  resolveInspectorClose: async (action) => {
    const { inspectorCloseRequest: request, inspectorEdits } = get();
    if (!request || request.saving) return;
    if (action === "cancel") {
      set({ inspectorCloseRequest: null });
      return;
    }
    const edits = request.ids.flatMap((id) => inspectorEdits[id] ? [inspectorEdits[id]] : []);
    if (edits.some((edit) => edit.saving)) return;
    if (action === "discard") {
      set((state) => removeInspectorTabs(state, request));
      return;
    }
    const dirty = edits.filter((edit) => edit.dirty);
    if (dirty.some((edit) => !edit.canSave)) return;
    const savingRequest = { ...request, saving: true, failed: false };
    set({ inspectorCloseRequest: savingRequest });
    // Multiple tabs can write to the same workspace. Finish each write before
    // starting the next and keep every target open if any write fails.
    let saved = true;
    for (const edit of dirty) {
      try {
        if (!await edit.save()) saved = false;
      } catch {
        saved = false;
      }
    }
    set((state) => {
      if (state.inspectorCloseRequest !== savingRequest) return state;
      return saved ? removeInspectorTabs(state, request) : { inspectorCloseRequest: { ...request, failed: true } };
    });
  },
  setInspectorWidth: (w) => {
    set({ inspectorWidth: w });
  },
  setInspectorRatio: (ratio) => {
    saveToStorage("inspector.ratio", ratio);
    set({ inspectorRatio: ratio });
  },
  setInspectorMaximized: (m) => set({ inspectorMaximized: m }),
  setFileTreeOpen: (open) => set((state) => ({
    fileTreeOpen: open,
    inspectorOpen: open || state.inspectorTabs.length > 0,
    ...(!open && state.inspectorTabs.length === 0 ? { inspectorMaximized: false } : {}),
  })),
  setPreviewFileTreeWidth: (width) => {
    saveToStorage("inspector.fileTreeWidth", width);
    set({ previewFileTreeWidth: width });
  },

  workspaceReferences: [],
  addWorkspaceReference: (reference) => set((state) => ({
    workspaceReferences: state.workspaceReferences.some((item) => item.cwd === reference.cwd && item.conversationKey === reference.conversationKey && item.path === reference.path)
      ? state.workspaceReferences
      : [...state.workspaceReferences, reference],
  })),
  removeWorkspaceReference: (cwd, path, conversationKey) => set((state) => ({
    workspaceReferences: state.workspaceReferences.filter((item) => item.cwd !== cwd || item.path !== path || item.conversationKey !== conversationKey),
  })),
  clearWorkspaceReferences: (cwd, conversationKey) => set((state) => ({
    workspaceReferences: state.workspaceReferences.filter((item) => item.cwd !== cwd || item.conversationKey !== conversationKey),
  })),
  moveWorkspaceReferences: (cwd, from, to) => set((state) => {
    const ownsReference = (item: WorkspaceReference, key: string) =>
      item.cwd === cwd && item.conversationKey === key;
    if (!state.workspaceReferences.some((item) => ownsReference(item, from)) ||
      state.workspaceReferences.some((item) => ownsReference(item, to))) return state;
    return {
      workspaceReferences: state.workspaceReferences.map((item) =>
        ownsReference(item, from) ? { ...item, conversationKey: to } : item),
    };
  }),
  fileTreeReveal: null,
  revealInFileTree: (cwd, path) => set({
    fileTreeReveal: { id: ++fileTreeRevealSequence, cwd, path },
    fileTreeOpen: true,
    inspectorOpen: true,
  }),
  clearFileTreeReveal: (id) => set((state) => state.fileTreeReveal?.id === id ? { fileTreeReveal: null } : state),

  settingsOpen: false,
  settingsScope: null,
  settingsSection: "general",
  settingsMobileMenuOpen: true,
  setSettingsMobileMenuOpen: (settingsMobileMenuOpen) => set({ settingsMobileMenuOpen }),
  setSettingsSection: (settingsSection) => set({ settingsSection, settingsMobileMenuOpen: false }),
  openSettings: (scope, section = "general") => set((state) => ({
    settingsOpen: true,
    settingsScope: scope,
    settingsSection: section,
    settingsMobileMenuOpen: (!state.settingsOpen || state.settingsScope !== scope) && section === "general",
  })),
  closeSettings: () => set({ settingsOpen: false }),

  inspectorResizing: false,
  setInspectorResizing: (r) => set({ inspectorResizing: r }),
}));

export const INSPECTOR_MIN = 280;
