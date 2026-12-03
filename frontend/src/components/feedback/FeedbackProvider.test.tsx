import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FeedbackProvider } from "./FeedbackProvider";
import { useFeedback } from "./feedback-context";
import i18n from "../../i18n";

function renderProbe() {
  const confirmSpy = vi.fn();
  function Probe() {
    const { confirm, toast } = useFeedback();
    return (
      <>
        <button type="button" onClick={() => void confirm({ title: "Delete?", message: "Really?", confirmLabel: "Delete" }).then(confirmSpy)}>
          open
        </button>
        <button type="button" onClick={() => toast("Saved!", "success")}>
          notify
        </button>
      </>
    );
  }
  render(
    <FeedbackProvider>
      <Probe />
    </FeedbackProvider>,
  );
  return { confirmSpy };
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  cleanup();
});

afterEach(() => {
  cleanup();
});

describe("FeedbackProvider confirm", () => {
  it("cancels on Escape and resolves false", async () => {
    const { confirmSpy } = renderProbe();
    fireEvent.click(screen.getByRole("button", { name: "open" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledWith(false));
  });

  it("restores focus to the trigger element after Escape", async () => {
    renderProbe();
    const trigger = screen.getByRole("button", { name: "open" });
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByRole("alertdialog");
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("does nothing on Escape while no confirmation is open", () => {
    renderProbe();
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("displays toast notifications", async () => {
    renderProbe();
    fireEvent.click(screen.getByRole("button", { name: "notify" }));
    expect(await screen.findByText("Saved!")).toBeInTheDocument();
  });
});
