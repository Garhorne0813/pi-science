import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SettingsDraftProvider, useSettingsDraft } from "./settings-draft";

function Probe() {
  const draft = useSettingsDraft();
  return (
    <div>
      <textarea
        aria-label="API key draft"
        value={draft.apiKeyInput.deepseek ?? ""}
        onChange={(event) => draft.setApiKeyInput({ deepseek: event.target.value })}
      />
    </div>
  );
}

describe("SettingsDraftProvider", () => {
  it("keeps the API-key draft when the provider stays mounted", () => {
    const { rerender } = render(
      <SettingsDraftProvider>
        <Probe />
      </SettingsDraftProvider>,
    );
    fireEvent.change(screen.getByLabelText("API key draft"), { target: { value: "sk-draft" } });

    rerender(
      <SettingsDraftProvider>
        <Probe />
      </SettingsDraftProvider>,
    );
    expect((screen.getByLabelText("API key draft") as HTMLTextAreaElement).value).toBe("sk-draft");
  });

  it("starts a new draft session when the host key changes", () => {
    const { rerender } = render(
      <SettingsDraftProvider key="project:general:open">
        <Probe />
      </SettingsDraftProvider>,
    );
    fireEvent.change(screen.getByLabelText("API key draft"), { target: { value: "sk-draft" } });
    rerender(
      <SettingsDraftProvider key="project:general:closed">
        <Probe />
      </SettingsDraftProvider>,
    );
    expect((screen.getByLabelText("API key draft") as HTMLTextAreaElement).value).toBe("");
  });

  it("refuses to read a draft outside its provider", () => {
    expect(() => render(<Probe />)).toThrow("useSettingsDraft must be used inside SettingsDraftProvider");
  });
});
