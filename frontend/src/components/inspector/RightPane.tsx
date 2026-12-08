import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { INSPECTOR_MIN, useUiStore } from "@/lib/ui";
import { cn } from "@/lib/ui";
import { previewFocusables } from "./preview-focus";

/** Dragging the divider below this pane width minimizes the pane while keeping
 *  its open tabs, matching the preview visibility button. */
const COLLAPSE_BELOW = 280;

/** The pane may never squeeze the conversation out on small windows. */
const MAX_FRACTION = 0.7;

/**
 * Resizable preview pane that can sit on either side of the conversation.
 * Its conversation-facing divider persists a viewport-relative split ratio,
 * with pixel minimum and maximum-fraction guards. Dragging toward the pane
 * minimizes it. Maximized, the pane covers all layout space to the right of
 * the sidebar while conversation hides.
 */
export function RightPane({
  children,
  onMinimize,
  side = "right",
  inert = false,
  visible = true,
}: {
  children: React.ReactNode;
  onMinimize: () => void;
  side?: "left" | "right";
  inert?: boolean;
  visible?: boolean;
}) {
  const { t } = useTranslation();
  // Field-level selectors so unrelated UI-store writes do not re-render the pane.
  const inspectorWidth = useUiStore((s) => s.inspectorWidth);
  const inspectorMaximized = useUiStore((s) => s.inspectorMaximized);
  const setInspectorWidth = useUiStore((s) => s.setInspectorWidth);
  const setInspectorRatio = useUiStore((s) => s.setInspectorRatio);
  const setInspectorMaximized = useUiStore((s) => s.setInspectorMaximized);
  // Keep divider drag state in the UI store so the pane's drag feedback stays
  // synchronized with the live width update.
  const dragging = useUiStore((s) => s.inspectorResizing);
  const setInspectorResizing = useUiStore((s) => s.setInspectorResizing);
  // Live width changes are applied directly once per animation frame. This
  // avoids reconciling the (potentially expensive) preview tree on every
  // pointermove; the persisted store is only written on pointer-up.
  const paneRef = useRef<HTMLDivElement | null>(null);
  const dragWidthRef = useRef<number | null>(null);
  const dragFrameRef = useRef<number | null>(null);

  // Maximized never outlives the pane — closing it returns the next pane
  // (possibly for a different artifact or session) to the normal split.
  useEffect(() => () => setInspectorMaximized(false), [setInspectorMaximized]);
  // Unmount safety net: a drag that ends by unmounting (pane closed mid-drag)
  // must not leave the resizing flag stuck on and freeze the layout forever.
  useEffect(() => () => setInspectorResizing(false), [setInspectorResizing]);
  useEffect(() => () => {
    if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
  }, []);

  const availableSplitWidth = () => {
    const mainWidth = document.getElementById("main-content")?.getBoundingClientRect().width ?? 0;
    const paneWidth = paneRef.current?.getBoundingClientRect().width ?? 0;
    const measured = mainWidth + paneWidth;
    return measured > 0 ? measured : window.innerWidth;
  };

  const clamp = (w: number) =>
    Math.max(
      INSPECTOR_MIN,
      Math.min(w, Math.round(availableSplitWidth() * MAX_FRACTION)),
    );

  const persistSplit = (width: number) => {
    setInspectorWidth(width);
    setInspectorRatio(width / availableSplitWidth());
  };

  // Re-project the persisted ratio whenever the viewport changes. This keeps
  // the conversation/preview split proportional on larger displays while the
  // pixel minimum and maximum fraction protect smaller windows.
  useEffect(() => {
    const onResize = () => {
      const current = useUiStore.getState();
      const next = clamp(Math.round(availableSplitWidth() * current.inspectorRatio));
      if (next !== current.inspectorWidth) setInspectorWidth(next);
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [setInspectorWidth]);

  // On small screens the pane is a full-screen overlay, so it must present
  // dialog semantics; the desktop split pane stays a plain region.
  const [mobileOverlay, setMobileOverlay] = useState(() =>
    window.matchMedia("(max-width: 1023.98px)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1023.98px)");
    const update = () => setMobileOverlay(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  // Full-screen dialog focus contract: move focus into the overlay when it
  // appears, trap Tab inside it, close on Escape, and hand focus back to the
  // element that opened it when it unmounts or resizes back to a split pane.
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!visible || !mobileOverlay || inert) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    paneRef.current?.focus();
    return () => {
      const origin = restoreFocusRef.current;
      if (origin?.isConnected) origin.focus();
      else document.querySelector<HTMLElement>("[data-inspector-restore]")?.focus();
      restoreFocusRef.current = null;
    };
  }, [mobileOverlay, inert, visible]);

  const onOverlayKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const nestedLayer = e.target instanceof Element ? e.target.closest('[popover], dialog, [role="dialog"]') : null;
    if (e.defaultPrevented || (nestedLayer && nestedLayer !== e.currentTarget)) return;
    if (e.key === "Escape") {
      const openTrigger = e.currentTarget.querySelector<HTMLButtonElement>('button[aria-haspopup][aria-expanded="true"]');
      if (openTrigger && openTrigger !== e.target) return;
      e.preventDefault();
      e.stopPropagation();
      if (openTrigger) openTrigger.click();
      else onMinimize();
      return;
    }
    if (e.key !== "Tab") return;
    const focusables = previewFocusables(e.currentTarget);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const onDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragWidthRef.current = inspectorWidth;
    setInspectorResizing(true);
  };

  const onDividerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const paneLeft = paneRef.current?.getBoundingClientRect().left ?? 0;
    // A right-side pane grows toward the left; a left-side pane grows toward
    // the right, so the same divider gesture maps to opposite width formulas.
    const w = side === "right" ? window.innerWidth - e.clientX : e.clientX - paneLeft;
    if (w < COLLAPSE_BELOW) {
      // End the drag before hiding the pane and preserving its mounted tabs.
      if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = null;
      dragWidthRef.current = null;
      e.currentTarget.releasePointerCapture(e.pointerId);
      paneRef.current?.style.removeProperty("width");
      setInspectorResizing(false);
      onMinimize();
      return;
    }
    const nextWidth = clamp(w);
    dragWidthRef.current = nextWidth;
    e.currentTarget.setAttribute("aria-valuenow", String(nextWidth));
    if (dragFrameRef.current === null) {
      // The sentinel also keeps synchronous requestAnimationFrame shims used
      // in tests from leaving a stale frame id behind.
      dragFrameRef.current = -1;
      const frame = requestAnimationFrame(() => {
        dragFrameRef.current = null;
        const liveWidth = dragWidthRef.current;
        if (liveWidth !== null && paneRef.current) paneRef.current.style.width = `${liveWidth}px`;
      });
      if (dragFrameRef.current !== null) dragFrameRef.current = frame;
    }
  };

  const onDividerPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const nextWidth = dragWidthRef.current;
    if (dragFrameRef.current !== null) cancelAnimationFrame(dragFrameRef.current);
    dragFrameRef.current = null;
    if (nextWidth !== null) {
      paneRef.current?.style.removeProperty("width");
      persistSplit(nextWidth);
    }
    dragWidthRef.current = null;
    setInspectorResizing(false);
  };

  const onDividerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = side === "right"
      ? (e.key === "ArrowLeft" ? 16 : -16)
      : (e.key === "ArrowRight" ? 16 : -16);
    persistSplit(clamp(inspectorWidth + delta));
  };

  return (
    <div
      ref={paneRef}
      hidden={!visible}
      inert={inert || !visible}
      aria-hidden={inert || undefined}
      role={mobileOverlay ? "dialog" : undefined}
      aria-modal={(!inert && mobileOverlay) || undefined}
      aria-label={mobileOverlay ? t("filePreview.openFiles") : undefined}
      tabIndex={mobileOverlay ? -1 : undefined}
      onKeyDownCapture={mobileOverlay ? (event) => {
        if (event.key === "Escape") onOverlayKeyDown(event);
      } : undefined}
      onKeyDown={mobileOverlay ? (event) => {
        if (event.key === "Tab") onOverlayKeyDown(event);
      } : undefined}
      className={cn(
        "fixed inset-0 z-50 block h-full w-full bg-surface outline-none lg:relative lg:inset-auto lg:z-auto",
        !visible && "!hidden",
        inspectorMaximized ? "min-w-0 lg:flex-1" : "lg:w-[var(--inspector-width)] lg:shrink-0",
        !inspectorMaximized && (side === "right" ? "lg:border-l lg:border-border" : "lg:border-r lg:border-border"),
        side === "left" && "order-1",
        dragging && "will-change-[width] select-none",
      )}
      style={{ "--inspector-width": `${inspectorWidth}px` } as CSSProperties}
    >
      <div className={cn("h-full", dragging && "pointer-events-none contain-layout contain-paint")}>{children}</div>
      {/* Drag divider: resize within the responsive min/max bounds; dragging
          toward the pane minimizes it while retaining its tabs. */}
      <div
        hidden={inspectorMaximized}
        role="separator"
        aria-orientation="vertical"
        aria-label={t("shell.resizePane")}
        aria-valuemin={INSPECTOR_MIN}
        aria-valuemax={Math.round(window.innerWidth * MAX_FRACTION)}
        aria-valuenow={inspectorWidth}
        tabIndex={mobileOverlay || inspectorMaximized ? -1 : 0}
        onPointerDown={onDividerPointerDown}
        onPointerMove={onDividerPointerMove}
        onPointerUp={onDividerPointerUp}
        onPointerCancel={onDividerPointerUp}
        onKeyDown={onDividerKeyDown}
        className={cn(
          "group absolute inset-y-0 z-10 hidden w-2 cursor-col-resize touch-none select-none",
          !inspectorMaximized && "lg:block",
          side === "right" ? "left-0" : "right-0",
        )}
      >
        <div
          className={cn(
            "absolute inset-y-0 w-[2px] transition-colors",
            side === "right" ? "left-0" : "right-0",
            dragging ? "bg-accent/60" : "bg-transparent group-hover:bg-accent/40",
          )}
        />
      </div>
    </div>
  );
}
