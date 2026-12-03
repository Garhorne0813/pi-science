import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { Dialog } from "./Dialog";
import { Modal } from "./Modal";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open modal</button>
      {open && <Modal title="Nested settings" onClose={() => setOpen(false)}><button type="button">Action</button></Modal>}
    </>
  );
}

describe("Modal", () => {
  it("moves focus inside the modal, exposes modal attributes, and restores focus on Escape", async () => {
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open modal" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Nested settings" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("open");
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nested settings" })).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("handles nested dialog Escape via layer stack without closing its Settings ancestor", async () => {
    const onParentClose = vi.fn();
    const onParentKeyDown = vi.fn();
    render(
      <div onKeyDown={onParentKeyDown}>
        <Dialog isOpen onOpenChange={(open) => { if (!open) onParentClose(); }} aria-label="Settings ancestor">
          <Harness />
        </Dialog>
      </div>,
    );
    const parentDialog = await screen.findByRole("dialog", { name: "Settings ancestor" });
    fireEvent.click(screen.getByRole("button", { name: "Open modal" }));
    const nestedDialog = await screen.findByRole("dialog", { name: "Nested settings" });

    fireEvent.keyDown(nestedDialog, { key: "a" });
    expect(onParentKeyDown).not.toHaveBeenCalled();

    fireEvent.keyDown(nestedDialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Nested settings" })).not.toBeInTheDocument());
    expect(onParentClose).not.toHaveBeenCalled();
    expect(parentDialog).toBeInTheDocument();
  });
});
