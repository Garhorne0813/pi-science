import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FilePreviewInspector } from "../../types/thread";
import { inspectorTabId, useUiStore } from "./store";

function file(path: string, content?: string): FilePreviewInspector {
  return {
    variant: "file",
    path,
    filename: path.split("/").pop() || path,
    cwd: "project",
    root: "workspace",
    content,
  };
}

beforeEach(() => {
  useUiStore.getState().closeInspector();
});

describe("inspector tabs", () => {
  it("keeps a published version distinct from the live file and another version", () => {
    const live = file("result.txt");
    const first = { ...live, sha256: "a".repeat(64), version: 1 };
    const second = { ...live, sha256: "b".repeat(64), version: 2 };
    for (const data of [live, first, second]) useUiStore.getState().openInspector(data);
    expect(useUiStore.getState().inspectorTabs).toHaveLength(3);
    expect(new Set([live, first, second].map(inspectorTabId)).size).toBe(3);
  });

  it("opens files in separate tabs and activates the newest one", () => {
    const first = file("results/one.txt");
    const second = file("results/two.txt");

    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);

    const state = useUiStore.getState();
    expect(state.inspectorTabs.map((tab) => tab.data)).toEqual([first, second]);
    expect(state.activeInspectorTabId).toBe(inspectorTabId(second));
    expect(state.inspectorData).toEqual(second);
  });

  it("focuses and refreshes an existing tab instead of duplicating it", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);

    const refreshedFirst = file("one.txt", "new inline content");
    useUiStore.getState().openInspector(refreshedFirst);

    const state = useUiStore.getState();
    expect(state.inspectorTabs).toHaveLength(2);
    expect(state.activeInspectorTabId).toBe(inspectorTabId(first));
    expect(state.inspectorData).toEqual(refreshedFirst);
    expect(state.inspectorTabs[0].data).toEqual(refreshedFirst);
  });

  it("keeps the active tab when a background tab closes", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);

    useUiStore.getState().closeInspectorTab(inspectorTabId(first));

    const state = useUiStore.getState();
    expect(state.inspectorTabs).toHaveLength(1);
    expect(state.activeInspectorTabId).toBe(inspectorTabId(second));
    expect(state.inspectorData).toEqual(second);
  });

  it("activates the neighboring tab and closes the pane after the final tab", () => {
    const first = file("one.txt");
    const second = file("two.txt");
    const third = file("three.txt");
    useUiStore.getState().openInspector(first);
    useUiStore.getState().openInspector(second);
    useUiStore.getState().openInspector(third);
    useUiStore.getState().activateInspectorTab(inspectorTabId(second));

    useUiStore.getState().closeInspectorTab(inspectorTabId(second));
    expect(useUiStore.getState().activeInspectorTabId).toBe(inspectorTabId(third));

    useUiStore.getState().closeInspectorTab(inspectorTabId(third));
    expect(useUiStore.getState().activeInspectorTabId).toBe(inspectorTabId(first));

    useUiStore.getState().closeInspectorTab(inspectorTabId(first));
    expect(useUiStore.getState()).toMatchObject({
      inspectorOpen: false,
      inspectorData: null,
      inspectorTabs: [],
      activeInspectorTabId: null,
    });
  });

  it("closes other and unpinned tabs in one update and includes pins in close-all", () => {
    const ui = useUiStore.getState();
    ui.setFileTreeOpen(true);
    const [first, second, third] = ["one.txt", "two.txt", "three.txt"].map((name) => file(name));
    for (const data of [first, second, third]) ui.openInspector(data);
    ui.toggleInspectorTabPin(inspectorTabId(second));
    expect(useUiStore.getState().inspectorTabs.map((tab) => tab.data)).toEqual([second, first, third]);

    const update = vi.fn();
    const unsubscribe = useUiStore.subscribe(update);
    try {
      ui.closeOtherInspectorTabs(inspectorTabId(third));
      expect(update).toHaveBeenCalledTimes(1);
      expect(useUiStore.getState().inspectorTabs.map((tab) => tab.data)).toEqual([second, third]);
      ui.closeUnpinnedInspectorTabs();
      expect(useUiStore.getState()).toMatchObject({ inspectorData: second, activeInspectorTabId: inspectorTabId(second) });
      ui.setInspectorMaximized(true);
      ui.closeAllInspectorTabs();
      expect(useUiStore.getState()).toMatchObject({
        inspectorTabs: [], activeInspectorTabId: null, inspectorData: null,
        inspectorMaximized: false, inspectorOpen: true, fileTreeOpen: true,
      });
    } finally {
      unsubscribe();
      ui.setFileTreeOpen(false);
    }
  });

  it("holds the whole close request until saves finish, and preserves every tab if a write fails", async () => {
    const ui = useUiStore.getState();
    const first = file("one.txt");
    const second = file("two.txt");
    const id = inspectorTabId(first);
    ui.openInspector(first);
    ui.openInspector(second);
    let finish!: (success: boolean) => void;
    const write = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    ui.setInspectorEdit(id, { dirty: true, saving: true, canSave: true, save: write });
    ui.closeAllInspectorTabs();
    await ui.resolveInspectorClose("discard");
    expect(useUiStore.getState().inspectorTabs).toHaveLength(2);
    await ui.resolveInspectorClose("cancel");
    expect(useUiStore.getState().inspectorCloseRequest).toBeNull();

    ui.setInspectorEdit(id, { dirty: true, saving: false, canSave: true, save: write });
    ui.closeAllInspectorTabs();
    const closing = ui.resolveInspectorClose("save");
    await ui.resolveInspectorClose("save");
    await ui.resolveInspectorClose("discard");
    expect(write).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().inspectorTabs).toHaveLength(2);
    finish(false);
    await closing;
    expect(useUiStore.getState()).toMatchObject({ inspectorCloseRequest: { failed: true }, inspectorTabs: [{ id }, { id: inspectorTabId(second) }] });

    const retry = ui.resolveInspectorClose("save");
    finish(true);
    await retry;
    expect(useUiStore.getState()).toMatchObject({ inspectorCloseRequest: null, inspectorEdits: {}, inspectorTabs: [] });
  });

  it("uses cwd and root as part of a file tab identity", () => {
    const workspaceFile = file("same.txt");
    const otherProject = { ...workspaceFile, cwd: "another-project" };
    const baseFile = { ...workspaceFile, root: "base" as const };

    expect(new Set([
      inspectorTabId(workspaceFile),
      inspectorTabId(otherProject),
      inspectorTabId(baseFile),
    ])).toHaveLength(3);
  });

  it("hides and restores the inspector without discarding open tabs", () => {
    const preview = file("report.md");
    useUiStore.getState().openInspector(preview);
    useUiStore.getState().setInspectorMaximized(true);

    useUiStore.getState().setInspectorVisible(false);
    expect(useUiStore.getState()).toMatchObject({
      inspectorOpen: false,
      inspectorMaximized: false,
      inspectorTabs: [{ data: preview }],
    });

    useUiStore.getState().setInspectorVisible(true);
    expect(useUiStore.getState()).toMatchObject({ inspectorOpen: true, inspectorData: preview });
  });
});

describe("theme system mode", () => {
  // jsdom has no matchMedia; install a single controllable fake for the whole
  // block. The store attaches its OS-scheme listener once per module load, so
  // the fake must stay reachable across tests (drive state through the
  // dispatch helper instead of re-stubbing).
  const controller: { currentDark: boolean; listener: (() => void) | null } = { currentDark: false, listener: null };
  let media: MediaQueryList;

  beforeAll(() => {
    media = {
      get matches() { return controller.currentDark; },
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: (_type: string, cb: () => void) => { controller.listener = cb; },
      removeEventListener: () => { controller.listener = null; },
      addListener: (cb: () => void) => { controller.listener = cb; },
      removeListener: () => { controller.listener = null; },
      dispatchEvent: () => false,
    } as unknown as MediaQueryList;
    vi.stubGlobal("matchMedia", () => media);
  });

  function switchOsScheme(dark: boolean) {
    controller.currentDark = dark;
    controller.listener?.();
  }

  it("follows the OS scheme while in system mode", () => {
    controller.currentDark = false;
    useUiStore.getState().setTheme("system");

    expect(useUiStore.getState().theme).toBe("system");
    expect(JSON.parse(localStorage.getItem("pi-science.theme") ?? "")).toBe("system");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

    switchOsScheme(true);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(useUiStore.getState().theme).toBe("system");
  });

  it("stops following the OS scheme after switching to a fixed theme", () => {
    controller.currentDark = true;
    useUiStore.getState().setTheme("system");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    useUiStore.getState().setTheme("light");
    expect(useUiStore.getState().theme).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

    // An OS change after leaving system mode must not repaint the document.
    switchOsScheme(false);
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
});

describe("locale system mode", () => {
  afterEach(() => {
    Object.defineProperty(navigator, "language", { value: "en-US", configurable: true });
  });

  it("resolves the browser language and keeps following languagechange", () => {
    Object.defineProperty(navigator, "language", { value: "zh-CN", configurable: true });
    useUiStore.getState().setLocale("system");

    expect(useUiStore.getState().locale).toBe("system");
    expect(JSON.parse(localStorage.getItem("pi-science.locale") ?? "")).toBe("system");
    expect(document.documentElement.lang).toBe("zh-Hans");

    // The browser language changes at runtime; the app must re-resolve.
    Object.defineProperty(navigator, "language", { value: "en-US", configurable: true });
    window.dispatchEvent(new Event("languagechange"));
    expect(document.documentElement.lang).toBe("en");
  });

  it("still applies a concrete locale after using system mode", () => {
    useUiStore.getState().setLocale("system");
    useUiStore.getState().setLocale("zh-Hans");

    expect(useUiStore.getState().locale).toBe("zh-Hans");
    expect(JSON.parse(localStorage.getItem("pi-science.locale") ?? "")).toBe("zh-Hans");
    expect(document.documentElement.lang).toBe("zh-Hans");
  });
});
