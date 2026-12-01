import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SettingsDraftProvider, useSettingsDraft } from "./settings-draft";

function Probe() {
  const draft = useSettingsDraft();
  return (
    <div>
      <span data-testid="tab">{draft.tab}</span>
      <textarea
        aria-label="API key draft"
        value={draft.apiKeyInput.deepseek ?? ""}
        onChange={(event) => draft.setApiKeyInput({ deepseek: event.target.value })}
      />
      <button type="button" onClick={() => draft.setTab("memory")}>
        Switch tab
      </button>
    </div>
  );
}

describe("SettingsDraftProvider", () => {
  it("keeps the unsaved tab and API-key draft across a shell remount", () => {
    const { rerender } = render(
      <SettingsDraftProvider initialTab="general">
        <Probe />
      </SettingsDraftProvider>,
    );
    fireEvent.change(screen.getByLabelText("API key draft"), { target: { value: "sk-draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch tab" }));
    expect(screen.getByTestId("tab")).toHaveTextContent("memory");

    // The host swaps Drawer <-> Dialog on resize; the provider stays mounted.
    rerender(
      <SettingsDraftProvider initialTab="general">
        <Probe />
      </SettingsDraftProvider>,
    );
    expect(screen.getByTestId("tab")).toHaveTextContent("memory");
    expect((screen.getByLabelText("API key draft") as HTMLTextAreaElement).value).toBe("sk-draft");
  });

  it("starts a new draft session when the host key changes", () => {
    const { rerender } = render(
      <SettingsDraftProvider key="project:general:open" initialTab="models">
        <Probe />
      </SettingsDraftProvider>,
    );
    fireEvent.change(screen.getByLabelText("API key draft"), { target: { value: "sk-draft" } });
    rerender(
      <SettingsDraftProvider key="project:general:closed" initialTab="models">
        <Probe />
      </SettingsDraftProvider>,
    );
    expect((screen.getByLabelText("API key draft") as HTMLTextAreaElement).value).toBe("");
  });

  it("refuses to read a draft outside its provider", () => {
    expect(() => render(<Probe />)).toThrow("useSettingsDraft must be used inside SettingsDraftProvider");
  });
});
