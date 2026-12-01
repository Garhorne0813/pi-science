import { useCallback, useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import type { ContextRenderProps, LayerAlignment, LayerPlacement } from "@astryxdesign/core/Layer";
import { usePopover } from "@astryxdesign/core/Popover";
import { useAnchorGeometry } from "./useAnchorGeometry";

export interface AnchoredOverlayOptions {
  /** Controlled open state. */
  open: boolean;
  /** Controlled open-state setter; also called when the layer dismisses itself. */
  onOpenChange: (open: boolean) => void;
  /** Element the layer is positioned against. */
  anchorRef: RefObject<HTMLElement | null>;
  /** Preferred side of the anchor. */
  placement?: LayerPlacement;
  /** Alignment along the placement axis. */
  alignment?: LayerAlignment;
  /** Clearance between anchor and layer, in pixels. */
  offset?: number;
  /** Optional design cap for the block size. */
  maxBlock?: number;
  /** Copy the anchor width onto the layer (field-style selects). */
  matchAnchorWidth?: boolean;
  /** Panel the anchor sits inside; the clearance is measured from its edge. */
  offsetFrom?: RefObject<HTMLElement | null>;
  /** Fixed width override (number of pixels or a CSS length). */
  width?: number | string;
  /** `dialog` exposes a labelled modal dialog; `none` leaves semantics to the content. */
  role?: "dialog" | "none";
  /** Accessible name for the dialog role. */
  label?: string;
  hasAutoFocus?: boolean;
  hasCloseButton?: boolean;
  isModal?: boolean;
  hasLightDismiss?: boolean;
  hasEscapeDismiss?: boolean;
  /** When false the layer cannot be opened and closes if it is open. */
  enabled?: boolean;
  /** Classes for the positioned layer container (surface, width, z-index). */
  className?: string;
}

/** Flex wrapper that lets a layer's content shrink and scroll inside its cap. */
const LAYER_CONTENT_CLASS = "flex min-h-0 flex-1 flex-col overflow-hidden";

export interface AnchoredOverlayTriggerProps {
  "aria-haspopup": "dialog" | "menu";
  "aria-expanded": boolean;
  "aria-controls": string;
  onClick: () => void;
}

/**
 * Thin adapter over Astryx's `usePopover` for the repo's overlay call sites:
 * controlled open state, a real trigger `onClick`, and a block-size cap derived
 * from the space around the anchor. Astryx still owns positioning (CSS anchor
 * positioning), light dismiss, Escape, and focus restore.
 */
export function useAnchoredOverlay({
  open,
  onOpenChange,
  anchorRef,
  placement = "below",
  alignment = "start",
  offset = 0,
  maxBlock,
  matchAnchorWidth = false,
  offsetFrom,
  width,
  role = "none",
  label,
  hasAutoFocus = true,
  hasCloseButton = false,
  isModal = false,
  hasLightDismiss = true,
  hasEscapeDismiss = true,
  enabled = true,
  className,
}: AnchoredOverlayOptions) {
  const openRef = useRef(open);
  const onOpenChangeRef = useRef(onOpenChange);
  openRef.current = open;
  onOpenChangeRef.current = onOpenChange;

  const popover = usePopover({
    anchorRef,
    role,
    dialogLabel: label,
    hasSurface: false,
    padding: 0,
    hasAutoFocus,
    hasCloseButton,
    isModal,
    hasLightDismiss,
    hasEscapeDismiss,
    className: LAYER_CONTENT_CLASS,
    onHide: () => {
      if (openRef.current) onOpenChangeRef.current(false);
    },
  });
  const { isOpen, show, hide } = popover;

  useEffect(() => {
    if (enabled && open && !isOpen) show();
    else if ((!enabled || !open) && isOpen) hide();
  }, [enabled, open, isOpen, show, hide]);

  const { remeasure, ...geometry } = useAnchorGeometry(anchorRef, {
    open: open && enabled,
    offset,
    maxBlock,
    matchAnchorWidth,
    offsetFrom,
    placement,
  });

  useEffect(() => {
    if (!enabled || !open) return;
    const frame = requestAnimationFrame(remeasure);
    return () => cancelAnimationFrame(frame);
  }, [enabled, open, remeasure]);

  const triggerProps = useMemo<AnchoredOverlayTriggerProps>(
    () => ({
      "aria-haspopup": role === "dialog" ? "dialog" : "menu",
      "aria-expanded": open,
      "aria-controls": popover.id,
      onClick: () => {
        if (enabled) onOpenChangeRef.current(!openRef.current);
      },
    }),
    [enabled, open, popover.id, role],
  );

  const renderOverlay = useCallback(
    (children: ReactNode, overrides?: ContextRenderProps): ReactNode => {
      if (!enabled || !open) return null;
      const style: React.CSSProperties = {
        maxHeight: geometry.maxBlock || undefined,
        ...(width !== undefined ? { width } : {}),
        ...(geometry.anchorWidth != null && width === undefined ? { width: geometry.anchorWidth } : {}),
      };
      return popover.render(children, {
        placement,
        alignment,
        offset: geometry.offset,
        className: `flex flex-col ${className ?? ""}`.trim(),
        style,
        ...overrides,
      });
    },
    [alignment, className, enabled, geometry.anchorWidth, geometry.maxBlock, geometry.offset, open, placement, popover, width],
  );

  return {
    triggerProps,
    /** Attach to the same element as `anchorRef`; wires the CSS anchor name. */
    triggerRef: popover.triggerRef,
    renderOverlay,
    isOpen: popover.isOpen,
    overlayId: popover.id,
  };
}
