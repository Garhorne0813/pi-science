import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { createMemoryRouter, createRoutesFromElements, Route, RouterProvider } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { FeedbackContext } from "../../components/feedback/feedback-context";
import { WorkspaceProvider } from "../../lib/workspace";
import { useUiStore } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";

const inspectorMockControl = vi.hoisted(() => {
  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  return {
    gate,
    release: () => resolveGate(),
    mountCount: 0,
  };
});

vi.mock("../../lib/memory", () => ({ useMemorySummary: () => ({ data: { pendingCount: 0 } }) }));
vi.mock("../../components/sidebar/FileBrowser", () => ({ FileBrowser: () => <span>Tree</span> }));
vi.mock("../../components/inspector/InspectorTabs", async () => {
  await inspectorMockControl.gate;
  return {
    InspectorTabs: function MockInspectorTabs() {
      const [draft, setDraft] = useState("initial");
      useEffect(() => {
        inspectorMockControl.mountCount += 1;
      }, []);
      return (
        <div>
          <input
            aria-label="Preview draft"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      );
    },
  };
});

import { ProjectsLayout } from "./ProjectsLayout";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  inspectorMockControl.mountCount = 0;
  useUiStore.setState({
    settingsOpen: false,
    settingsScope: null,
    contextPanelCollapsed: false,
    sidebarWidth: 240,
    fileTreeOpen: false,
    inspectorOpen: false,
    inspectorTabs: [],
    activeInspectorTabId: null,
    inspectorData: null,
  });
  useRuntimeStore.setState({
    sessions: [],
    sessionsHasMore: false,
    sessionsLoading: false,
    loadMoreSessions: vi.fn(async () => 0),
    activeSessionId: null,
    cwd: "proj",
    loadSessions: vi.fn(async () => []),
    deleteSession: vi.fn(async () => undefined),
    createNewSession: vi.fn(async () => "created"),
    forkSession: vi.fn(async () => "forked"),
  });
});

afterEach(() => {
  cleanup();
});

describe("ProjectsLayout cold preview stability (P1)", () => {
  it("does not remount InspectorTabs or lose unsaved draft and focus when parent re-renders after Suspense resolution", async () => {
    const router = createMemoryRouter(createRoutesFromElements(
      <Route path="/workspace/:cwd" element={<WorkspaceProvider><ProjectsLayout /></WorkspaceProvider>}>
        <Route path="files" element={<span>Files view</span>} />
      </Route>,
    ), { initialEntries: ["/workspace/proj/files"] });
    render(<FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}><RouterProvider router={router} /></FeedbackContext.Provider>);

    // Open a file tab BEFORE the lazy InspectorTabs chunk finishes resolving,
    // forcing the preview to mount via the Suspense path.
    act(() => {
      useUiStore.getState().openInspector({
        variant: "file",
        path: "notes.md",
        filename: "notes.md",
        root: "workspace",
        cwd: "proj",
        content: "# Notes",
      });
    });

    expect(screen.getAllByText(i18n.t("inspector.loading")).length).toBeGreaterThanOrEqual(1);

    // Resolve the lazy InspectorTabs module; Suspense mounts MockInspectorTabs.
    await act(async () => {
      inspectorMockControl.release();
      await inspectorMockControl.gate;
    });

    const draftInput = await screen.findByRole("textbox", { name: "Preview draft" });
    expect(inspectorMockControl.mountCount).toBe(1);

    // Edit the draft and keep focus on it, then trigger a parent ProjectsLayout re-render.
    draftInput.focus();
    fireEvent.change(draftInput, { target: { value: "unsaved user edit" } });
    expect(draftInput).toHaveValue("unsaved user edit");
    expect(document.activeElement).toBe(draftInput);

    act(() => {
      useUiStore.getState().setSidebarWidth(280);
      useUiStore.getState().setContextPanelCollapsed(true);
    });

    await waitFor(() => {
      expect(useUiStore.getState().contextPanelCollapsed).toBe(true);
    });

    // Exact same DOM node, mount count, unsaved draft value, and focus must survive.
    const afterInput = screen.getByRole("textbox", { name: "Preview draft" });
    expect(afterInput).toBe(draftInput);
    expect(afterInput).toHaveValue("unsaved user edit");
    expect(document.activeElement).toBe(draftInput);
    expect(inspectorMockControl.mountCount).toBe(1);
  });
});
