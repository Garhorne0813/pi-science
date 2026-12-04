import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryDialog } from "./MemoryDialog";
import i18n from "../../i18n";

type Listener = (event: { matches: boolean }) => void;

function installCompactMatchMedia(compact: boolean) {
  const listeners = new Set<Listener>();
  let matches = compact;
  const media = (query: string) => ({
    get matches() {
      return query.includes("max-width") ? matches : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_type: string, listener: Listener) => listeners.delete(listener),
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
    dispatchEvent: () => false,
  });
  vi.stubGlobal("matchMedia", media);
  return (next: boolean) => {
    matches = next;
    act(() => {
      for (const listener of listeners) listener({ matches: next });
    });
  };
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MemoryDialog", () => {
  it("docks as a bottom sheet on compact viewports and keeps the draft across the shell change", () => {
    const setCompact = installCompactMatchMedia(false);
    render(
      <MemoryDialog title="Memory review" close={() => {}}>
        <textarea aria-label="Draft note" />
      </MemoryDialog>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.style.height).toBe("");
    fireEvent.change(screen.getByLabelText("Draft note"), { target: { value: "keep me" } });

    setCompact(true);

    const docked = screen.getByRole("dialog");
    expect(docked.style.height).toBe("90dvh");
    expect(docked.style.borderRadius).toBe("16px 16px 0 0");
    expect((screen.getByLabelText("Draft note") as HTMLTextAreaElement).value).toBe("keep me");

    setCompact(false);
    const expanded = screen.getByRole("dialog");
    expect(expanded.style.height).toBe("");
    // Leaving the sheet restores every corner to the dialog's own radius.
    expect(expanded.style.borderRadius).toBe("");
    expect((screen.getByLabelText("Draft note") as HTMLTextAreaElement).value).toBe("keep me");
  });
});
