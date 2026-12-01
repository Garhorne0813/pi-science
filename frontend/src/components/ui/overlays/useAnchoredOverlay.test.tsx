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
});
