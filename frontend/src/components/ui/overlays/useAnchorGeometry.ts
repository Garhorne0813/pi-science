import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { LayerPlacement } from "@astryxdesign/core/Layer";
import { overlayGeometry, overlayOffset } from "./overlay-geometry";

export interface AnchorGeometryOptions {
  /** Whether the overlay is open; geometry is measured only while it is. */
  open: boolean;
  /** Clearance between the anchor and the overlay, in pixels. */
  offset: number;
  /** Optional design cap, in pixels. */
  maxBlock?: number;
  /** Copy the anchor width onto the overlay (field-style selects). */
  matchAnchorWidth?: boolean;
  /** Panel the anchor sits inside; folds the row inset into the offset. */
  offsetFrom?: RefObject<HTMLElement | null>;
  /** Side the overlay prefers; only start/end fold the inset in. */
  placement?: LayerPlacement;
}

export interface AnchorGeometryState {
  /** Tallest the overlay may grow, in pixels. */
  maxBlock: number;
  /** Width to copy from the anchor when the overlay should match it. */
  anchorWidth: number | null;
  /** Clearance between the anchor and the overlay, in pixels. */
  offset: number;
  /** Whether a measurement has landed; a zero cap is real only when true. */
  measured: boolean;
}

const INITIAL_GEOMETRY: AnchorGeometryState = { maxBlock: 0, anchorWidth: null, offset: 0, measured: false };

/**
 * Tracks the room available around an anchor and exposes the matching overlay
 * cap. Re-measures on viewport resize, any document scroll (capture, so inner
 * scroll containers count), the visual viewport, and anchor size changes.
 */
export function useAnchorGeometry(
  anchorRef: RefObject<HTMLElement | null>,
  { open, offset, maxBlock, matchAnchorWidth = false, offsetFrom, placement = "below" }: AnchorGeometryOptions,
): AnchorGeometryState & { remeasure: () => void } {
  const [geometry, setGeometry] = useState<AnchorGeometryState>({ ...INITIAL_GEOMETRY, offset });
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;

  const measure = useCallback(() => {
    const anchor = anchorRef.current;
    const visualViewport = typeof window === "undefined" ? null : window.visualViewport;
    const next: AnchorGeometryState = {
      ...overlayGeometry({
        anchor,
        viewport: visualViewport
          ? { width: visualViewport.width, height: visualViewport.height, offsetLeft: visualViewport.offsetLeft, offsetTop: visualViewport.offsetTop }
          : { width: window.innerWidth, height: window.innerHeight },
        offset,
        maxBlock,
        matchAnchorWidth,
      }),
      offset: overlayOffset({ anchor, panel: offsetFrom?.current ?? null, placement, offset }),
      measured: true,
    };
    const current = geometryRef.current;
    if (
      current.measured &&
      current.maxBlock === next.maxBlock &&
      current.anchorWidth === next.anchorWidth &&
      current.offset === next.offset
    ) {
      return;
    }
    geometryRef.current = next;
    setGeometry(next);
  }, [anchorRef, offset, maxBlock, matchAnchorWidth, offsetFrom, placement]);

  useLayoutEffect(() => {
    if (open) measure();
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const handleDocumentScroll = (event: Event) => {
      const target = event.target;
      if (target === document || target === document.documentElement || target === document.body) {
        measure();
        return;
      }
      if (!(target instanceof Node)) return;
      const anchor = anchorRef.current;
      const panel = offsetFrom?.current ?? null;
      if (
        (anchor !== null && target !== anchor && target.contains(anchor)) ||
        (panel !== null && target !== panel && target.contains(panel))
      ) {
        measure();
      }
    };
    window.addEventListener("resize", measure);
    document.addEventListener("scroll", handleDocumentScroll, true);
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener("resize", measure);
    visualViewport?.addEventListener("scroll", measure);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && anchorRef.current) {
      observer = new ResizeObserver(measure);
      observer.observe(anchorRef.current);
      if (offsetFrom?.current) observer.observe(offsetFrom.current);
    }
    return () => {
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", handleDocumentScroll, true);
      visualViewport?.removeEventListener("resize", measure);
      visualViewport?.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [open, measure, anchorRef, offsetFrom]);

  return { ...geometry, remeasure: measure };
}
