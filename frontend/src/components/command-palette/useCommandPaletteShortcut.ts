import { useCallback, useEffect, useRef, useState } from "react";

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

/** Manages lazy mount + Cmd+K / Ctrl+K shortcut + focus restoration for WorkspaceCommandPalette. */
export function useCommandPaletteShortcut() {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);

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

  const setPaletteOpen = useCallback((next: boolean) => {
    if (next) {
      if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
        openerRef.current = document.activeElement;
      }
      setHasOpened(true);
      setOpen(true);
      return;
    }
    setOpen(false);
    restoreFocusIfLost();
  }, [restoreFocusIfLost]);

  const openPalette = useCallback(() => setPaletteOpen(true), [setPaletteOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isCommandPaletteShortcut(event)) return;
      event.preventDefault();
      setOpen((prev) => {
        if (!prev) {
          if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
            openerRef.current = document.activeElement;
          }
          setHasOpened(true);
          return true;
        }
        restoreFocusIfLost();
        return false;
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [restoreFocusIfLost]);

  return {
    open,
    hasOpened,
    openPalette,
    setPaletteOpen,
  };
}
