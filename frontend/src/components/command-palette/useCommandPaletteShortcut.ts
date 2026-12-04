import { useCallback, useEffect, useReducer, useRef } from "react";

export const preloadCommandPalette = () => void import("./WorkspaceCommandPalette");

export function isCommandPaletteShortcut(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k";
}

export function formatCommandPaletteShortcutHint(): string {
  if (typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)) {
    return "⌘K";
  }
  return "Ctrl+K";
}

export interface PaletteState {
  open: boolean;
  hasOpened: boolean;
}

export type PaletteAction = { type: "open" } | { type: "close" } | { type: "toggle" };

/** Pure state transitions so focus capture/restoration stay in event handlers. */
export function paletteReducer(state: PaletteState, action: PaletteAction): PaletteState {
  switch (action.type) {
    case "open":
      return state.open ? state : { open: true, hasOpened: true };
    case "close":
      return state.open ? { ...state, open: false } : state;
    case "toggle":
      return { open: !state.open, hasOpened: state.hasOpened || !state.open };
    default:
      return state;
  }
}

/** Manages lazy mount + Cmd+K / Ctrl+K shortcut + focus restoration for WorkspaceCommandPalette. */
export function useCommandPaletteShortcut() {
  const [state, dispatch] = useReducer(paletteReducer, { open: false, hasOpened: false });
  const openRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    openRef.current = state.open;
  }, [state.open]);

  const restoreFocusIfLost = useCallback(() => {
    const opener = openerRef.current;
    openerRef.current = null;
    if (!opener) return;
    window.requestAnimationFrame(() => {
      if (opener.isConnected && document.activeElement === document.body) {
        opener.focus();
      }
    });
  }, []);

  const captureOpener = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) openerRef.current = active;
  }, []);

  const setPaletteOpen = useCallback((next: boolean) => {
    if (next) {
      if (!openRef.current) captureOpener();
      dispatch({ type: "open" });
      return;
    }
    if (openRef.current) {
      dispatch({ type: "close" });
      restoreFocusIfLost();
    }
  }, [captureOpener, restoreFocusIfLost]);

  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isCommandPaletteShortcut(event)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (openRef.current) {
        dispatch({ type: "close" });
        restoreFocusIfLost();
        return;
      }
      captureOpener();
      dispatch({ type: "open" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [captureOpener, restoreFocusIfLost]);

  return {
    open: state.open,
    hasOpened: state.hasOpened,
    openPalette,
    setPaletteOpen,
  };
}
