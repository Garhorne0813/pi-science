import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { SettingsMovedSectionRedirect } from "./SettingsMovedSectionRedirect";
import { useUiStore } from "../../lib/ui";
import type { SettingsSection } from "../../lib/settings/settings-sections";

function mount(settingsSection: SettingsSection, scope: string | null = null) {
  useUiStore.setState({ settingsOpen: true, settingsScope: scope, settingsSection });
  return render(
    <MemoryRouter initialEntries={[scope ? `/workspace/${encodeURIComponent(scope)}` : "/"]}>
      <SettingsMovedSectionRedirect />
      <Routes>
        <Route path="/tools" element={<div>global-tools</div>} />
        <Route path="/workspace/:cwd/tools" element={<div>workspace-tools</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  useUiStore.setState({ settingsOpen: false, settingsScope: null, settingsSection: "general" });
});

describe("SettingsMovedSectionRedirect", () => {
  it("sends a global capability section to the global tools hub", async () => {
    mount("skills");
    expect(await screen.findByText("global-tools")).toBeInTheDocument();
    expect(useUiStore.getState().settingsOpen).toBe(false);
  });

  it("sends a workspace capability section to its tools category", async () => {
    mount("environments", "proj");
    expect(await screen.findByText("workspace-tools")).toBeInTheDocument();
    expect(useUiStore.getState().settingsOpen).toBe(false);
  });

  it("leaves an ordinary settings section alone", () => {
    mount("agent", "proj");
    expect(screen.queryByText("workspace-tools")).not.toBeInTheDocument();
    expect(screen.queryByText("global-tools")).not.toBeInTheDocument();
    expect(useUiStore.getState().settingsOpen).toBe(true);
  });
});
