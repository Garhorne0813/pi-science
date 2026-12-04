import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { paletteReducer, useCommandPaletteShortcut } from "./useCommandPaletteShortcut";

function Probe() {
  const { open, hasOpened, openPalette, setPaletteOpen } = useCommandPaletteShortcut();
  return (
    <div>
      <button type="button" onClick={openPalette}>Trigger</button>
      {hasOpened && (
        <button type="button" onClick={() => setPaletteOpen(false)}>Close</button>
      )}
      <output data-testid="palette-state">{open ? "open" : "closed"}</output>
    </div>
  );
}

const state = () => screen.getByTestId("palette-state").textContent;

describe("paletteReducer", () => {
  it("keeps transitions pure and does not mutate the previous state", () => {
    const closed = { open: false, hasOpened: false };
    const opened = paletteReducer(closed, { type: "open" });
    expect(closed).toEqual({ open: false, hasOpened: false });
    expect(opened).toEqual({ open: true, hasOpened: true });
    expect(paletteReducer(opened, { type: "open" })).toBe(opened);
    expect(paletteReducer(opened, { type: "close" })).toEqual({ open: false, hasOpened: true });
    expect(paletteReducer(closed, { type: "close" })).toBe(closed);
    expect(paletteReducer(closed, { type: "toggle" })).toEqual({ open: true, hasOpened: true });
    expect(paletteReducer({ open: true, hasOpened: true }, { type: "toggle" })).toEqual({
      open: false,
      hasOpened: true,
    });
  });
});

describe("useCommandPaletteShortcut", () => {
  afterEach(cleanup);

  it("opens once per press and ignores auto-repeat keydown events", () => {
    render(<Probe />);

    fireEvent.keyDown(window, { key: "k", ctrlKey: true, repeat: true });
    expect(state()).toBe("closed");

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(state()).toBe("open");

    fireEvent.keyDown(window, { key: "k", metaKey: true, repeat: true });
    expect(state()).toBe("open");

    fireEvent.keyDown(window, { key: "k", metaKey: true, repeat: true });
    expect(state()).toBe("open");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(state()).toBe("closed");
  });

  it("does not toggle twice when rendered under StrictMode", () => {
    render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(state()).toBe("open");
    expect(screen.queryByRole("button", { name: "Close" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(state()).toBe("closed");
  });

  it("keeps the open state idempotent for repeated onOpenChange(true) calls", () => {
    render(<Probe />);
    fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    expect(state()).toBe("open");
    fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    expect(state()).toBe("open");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(state()).toBe("closed");
  });
});
