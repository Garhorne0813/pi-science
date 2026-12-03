/** Shared geometry for anchored overlays.
 *
 *  Astryx positions popovers with CSS anchor positioning, but the browser does
 *  not cap the surface to the space actually available beside the anchor. This
 *  module computes that cap once, from the anchor box and the viewport, so every
 *  overlay (menus, cards, selects) can scroll inside the visible area instead of
 *  running past the viewport edge or flipping to the wrong side.
 */

/** Minimum breathing room between an overlay and the viewport edge. */
export const OVERLAY_GUTTER_PX = 16;

/** Clearance between an anchor and its overlay, in pixels. */
export const OVERLAY_OFFSET = {
  menu: 6,
  modelMenu: 8,
  submenu: 4,
  card: 4,
} as const;

export interface OverlayViewport {
  width: number;
  /** Visible height; with a visual viewport this is the zoomed viewport, not the layout viewport. */
  height: number;
  /** Visual-viewport offset from the layout viewport, in pixels. */
  offsetLeft?: number;
  offsetTop?: number;
}

export interface OverlayGeometry {
  /** Tallest the overlay may grow, in pixels. */
  maxBlock: number;
  /** Width to copy from the anchor when the overlay should match it. */
  anchorWidth: number | null;
}

export interface OverlayGeometryInput {
  anchor: HTMLElement | null;
  viewport: OverlayViewport;
  offset: number;
  maxBlock?: number;
  matchAnchorWidth?: boolean;
}

/** Space between the anchor and the viewport edge, on the roomier side. */
export function overlayGeometry({
  anchor,
  viewport,
  offset,
  maxBlock,
  matchAnchorWidth = false,
}: OverlayGeometryInput): OverlayGeometry {
  if (!anchor) {
    return { maxBlock: maxBlock ?? 0, anchorWidth: null };
  }
  const rect = anchor.getBoundingClientRect();
  const top = viewport.offsetTop ?? 0;
  const above = rect.top - top - OVERLAY_GUTTER_PX - offset;
  const below = top + viewport.height - rect.bottom - OVERLAY_GUTTER_PX - offset;
  // The cap is hard: when only 40px are visible, the overlay gets 40px, never
  // a "minimum" that would run past the edge.
  const available = Math.max(0, Math.floor(Math.max(above, below)));
  const capped = maxBlock == null ? available : Math.min(maxBlock, available);
  return {
    maxBlock: Math.max(0, Math.floor(capped)),
    anchorWidth: matchAnchorWidth ? Math.floor(rect.width) : null,
  };
}

export interface OverlayOffsetInput {
  /** Element the layer is attached to. */
  anchor: HTMLElement | null;
  /** Panel the anchor sits inside; the clearance is measured from its edge. */
  panel: HTMLElement | null;
  placement: "above" | "below" | "start" | "end";
  /** Base clearance between the panel edge and the layer, in pixels. */
  offset: number;
}

/**
 * Clearance for a layer whose anchor is a row inset inside a panel (a submenu
 * next to a menu item). The visible gap belongs to the panel edge, like the
 * gap of the panel itself, so add the row's inset to the base clearance.
 * Block-side placements keep their offset: the anchor is the trigger itself.
 */
export function overlayOffset({ anchor, panel, placement, offset }: OverlayOffsetInput): number {
  if (!anchor || !panel || (placement !== "start" && placement !== "end")) return offset;
  const anchorRect = anchor.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  const inset = placement === "end" ? panelRect.right - anchorRect.right : anchorRect.left - panelRect.left;
  return offset + Math.max(0, inset);
}
