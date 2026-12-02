import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { useAnchoredOverlay } from "./useAnchoredOverlay";

const popover = vi.hoisted(() => ({
  id: "overlay-surface",
  show: vi.fn(),
  hide: vi.fn(),
}));

vi.mock("@astryxdesign/core/Popover", () => ({
  usePopover: () => ({
    id: popover.id,
    isOpen: true,
    show: popover.show,
    hide: popover.hide,
    triggerRef: { current: null },
    render: (children: ReactNode, options: { style?: React.CSSProperties }) => (
      <div data-testid="overlay-surface" style={options.style}>{children}</div>
    ),
  }),
}));

function Probe() {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const { renderOverlay } = useAnchoredOverlay({
    open: true,
    onOpenChange: () => {},
    anchorRef,
    placement: "below",
  });
  return (
    <div>
      <button ref={anchorRef} type="button">anchor</button>
      {renderOverlay(<div>content</div>)}
    </div>
  );
}

const originalHeight = window.innerHeight;

afterEach(() => {
  Object.defineProperty(window, "innerHeight", { value: originalHeight, configurable: true });
});

describe("useAnchoredOverlay", () => {
  it("caps the surface at the measured zero room instead of leaving it unbounded", () => {
    Object.defineProperty(window, "innerHeight", { value: 0, configurable: true });
    render(<Probe />);
    expect(screen.getByTestId("overlay-surface").style.maxHeight).toBe("0px");
  });

  it("caps the surface at the room left above the viewport gutter", () => {
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    render(<Probe />);
    expect(screen.getByTestId("overlay-surface").style.maxHeight).toBe("784px");
  });

  it("re-measures when the viewport changes without waiting for another frame", async () => {
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    render(<Probe />);
    Object.defineProperty(window, "innerHeight", { value: 400, configurable: true });
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(screen.getByTestId("overlay-surface").style.maxHeight).toBe("384px");
  });

  it("ignores unrelated inner scroll events and bails out when measured geometry is unchanged", () => {
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    let renderCount = 0;
    let anchorTop = 100;
    let getRectCalls = 0;

    function CountingProbe() {
      renderCount += 1;
      const anchorRef = useRef<HTMLButtonElement>(null);
      const { renderOverlay } = useAnchoredOverlay({
        open: true,
        onOpenChange: () => {},
        anchorRef,
        placement: "below",
      });
      return (
        <div>
          <div data-testid="ancestor-scroller">
            <button
              ref={(node) => {
                anchorRef.current = node;
                if (node) {
                  node.getBoundingClientRect = () => {
                    getRectCalls += 1;
                    return {
                      top: anchorTop,
                      bottom: anchorTop + 32,
                      left: 20,
                      right: 120,
                      width: 100,
                      height: 32,
                      x: 20,
                      y: anchorTop,
                      toJSON: () => ({}),
                    };
                  };
                }
              }}
              type="button"
            >
              anchor
            </button>
          </div>
          <div data-testid="unrelated-scroller" />
          {renderOverlay(<div data-testid="inner-menu-scroller">content</div>)}
        </div>
      );
    }

    render(<CountingProbe />);
    const baselineRenders = renderCount;
    const baselineRectCalls = getRectCalls;

    // 30 scroll ticks inside the overlay or an unrelated sibling scroller must
    // trigger zero getBoundingClientRect calls and zero React re-renders.
    const innerMenu = screen.getByTestId("inner-menu-scroller");
    const unrelated = screen.getByTestId("unrelated-scroller");
    act(() => {
      for (let i = 0; i < 15; i += 1) {
        innerMenu.dispatchEvent(new Event("scroll", { bubbles: false }));
        unrelated.dispatchEvent(new Event("scroll", { bubbles: false }));
      }
    });
    expect(getRectCalls).toBe(baselineRectCalls);
    expect(renderCount).toBe(baselineRenders);

    // Ancestor scroll with unchanged geometry measures once but bails out of setState.
    const ancestor = screen.getByTestId("ancestor-scroller");
    act(() => {
      ancestor.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(getRectCalls).toBeGreaterThan(baselineRectCalls);
    expect(renderCount).toBe(baselineRenders);

    // Ancestor scroll that moves the anchor updates maxHeight immediately.
    anchorTop = 300;
    act(() => {
      ancestor.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(renderCount).toBe(baselineRenders + 1);
    expect(screen.getByTestId("overlay-surface").style.maxHeight).toBe("452px");
  });
});
