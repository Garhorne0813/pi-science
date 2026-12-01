import { describe, expect, it } from "vitest";
import { OVERLAY_GUTTER_PX, OVERLAY_MIN_BLOCK_PX, OVERLAY_OFFSET, overlayGeometry } from "./overlay-geometry";

function anchorAt(top: number, bottom: number, width = 200): HTMLElement {
  return {
    getBoundingClientRect: () => ({ top, bottom, left: 0, right: width, width, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }),
  } as HTMLElement;
}

describe("overlayGeometry", () => {
  it("uses the roomier side minus the gutter and offset", () => {
    const geometry = overlayGeometry({
      anchor: anchorAt(300, 340),
      viewport: { width: 1440, height: 1000 },
      offset: OVERLAY_OFFSET.menu,
    });
    expect(geometry.maxBlock).toBe(1000 - 340 - OVERLAY_GUTTER_PX - OVERLAY_OFFSET.menu);
  });

  it("caps at the design maximum", () => {
    const geometry = overlayGeometry({
      anchor: anchorAt(300, 340),
      viewport: { width: 1440, height: 1000 },
      offset: OVERLAY_OFFSET.menu,
      maxBlock: 22 * 16,
    });
    expect(geometry.maxBlock).toBe(22 * 16);
  });

  it("flips to the short side when the preferred side is tiny", () => {
    const geometry = overlayGeometry({
      anchor: anchorAt(700, 740),
      viewport: { width: 1024, height: 760 },
      offset: OVERLAY_OFFSET.menu,
    });
    expect(geometry.maxBlock).toBe(700 - OVERLAY_GUTTER_PX - OVERLAY_OFFSET.menu);
  });

  it("never collapses below the minimum block", () => {
    const geometry = overlayGeometry({
      anchor: anchorAt(10, 60),
      viewport: { width: 375, height: 80 },
      offset: OVERLAY_OFFSET.menu,
    });
    expect(geometry.maxBlock).toBe(OVERLAY_MIN_BLOCK_PX);
  });

  it("copies the anchor width only when asked", () => {
    expect(overlayGeometry({ anchor: anchorAt(0, 40, 321), viewport: { width: 800, height: 600 }, offset: 6 }).anchorWidth).toBeNull();
    expect(
      overlayGeometry({ anchor: anchorAt(0, 40, 321), viewport: { width: 800, height: 600 }, offset: 6, matchAnchorWidth: true }).anchorWidth,
    ).toBe(321);
  });
});
