import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { blankComposerDraftKey } from "../../lib/client/session-key";
import { useUiStore } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { FeedbackProvider } from "../feedback/FeedbackProvider";
import { WorkspaceSessionList } from "./WorkspaceSessionList";

const cwd = "/workspace";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  useRuntimeStore.setState({
    cwd,
    sessions: [{ id: "session-a", cwd, name: "Alpha" }, { id: "session-b", cwd, name: "Beta" }],
    activeSessionId: null,
    working: false,
  });
});

afterEach(async () => {
  // Drain Astryx's single-frame pending live-region announcement queue so an
  // error toast from one test cannot land during the next test.
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  for (const region of document.querySelectorAll("[data-astryx-live-region]")) {
    region.textContent = "";
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function LocationProbe() {
  return <p data-testid="location">{useLocation().pathname}</p>;
}

function renderList(query = "") {
  return render(
    <MemoryRouter initialEntries={["/elsewhere"]}>
      <FeedbackProvider>
        <WorkspaceSessionList cwd={cwd} query={query} />
        <LocationProbe />
      </FeedbackProvider>
    </MemoryRouter>,
  );
}

async function openMenu(name: string) {
  const trigger = screen.getByRole("button", { name: `Manage conversation: ${name}` });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  return screen.findByRole("menu");
}

async function openRename(name: string) {
  const menu = await openMenu(name);
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename conversation" }));
  return within(await screen.findByRole("dialog")).getByLabelText("Rename conversation");
}

it.each(["text", "references"] as const)("stays on a workspace history entry that owns unsent %s", async (kind) => {
  const path = `/workspace/${encodeURIComponent(cwd)}`;
  const key = "returning-to-draft";
  const { loadSessions: originalLoadSessions, sessions } = useRuntimeStore.getState();
  const loaded = Promise.resolve(sessions);
  const loadSessions = vi.fn(() => loaded);
  useRuntimeStore.setState({ loadSessions });
  const scope = blankComposerDraftKey(cwd, key);
  if (kind === "text") {
    useRuntimeStore.getState().setDraft("unfinished next message", scope);
  } else {
    useUiStore.getState().addWorkspaceReference({ cwd, conversationKey: scope, path: "next.txt", name: "next.txt", isDir: false });
  }
  try {
    render(
      <MemoryRouter initialEntries={[{ pathname: path, key }]}>
        <FeedbackProvider>
          <WorkspaceSessionList cwd={cwd} />
          <LocationProbe />
        </FeedbackProvider>
      </MemoryRouter>,
    );
    expect(loadSessions).toHaveBeenCalledWith(cwd);
    await act(async () => { await loaded; });
    expect(screen.getByTestId("location").textContent).toBe(path);
  } finally {
    useRuntimeStore.getState().setDraft("", scope);
    useUiStore.getState().clearWorkspaceReferences(cwd, scope);
    useRuntimeStore.setState({ loadSessions: originalLoadSessions });
  }
});

describe("conversation menu actions", () => {
  it("lists rename, regenerate, fork and delete in order without navigating", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderList();

    const menu = await openMenu("Alpha");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Rename conversation",
      "Regenerate title with AI",
      "Fork conversation",
      "Delete conversation",
    ]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename conversation" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/elsewhere");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefills the rename dialog with the title shown in the list", async () => {
    vi.stubGlobal("fetch", vi.fn());
    renderList();
    expect(await openRename("Alpha")).toHaveValue("Alpha");
  });

  it("disables save for whitespace-only and over-long titles", async () => {
    vi.stubGlobal("fetch", vi.fn());
    renderList();
    const input = await openRename("Alpha");
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.change(input, { target: { value: "   " } });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: "x".repeat(51) } });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: "x".repeat(50) } });
    expect(save).toBeEnabled();
    fireEvent.change(input, { target: { value: "  Two   words " } });
    expect(save).toBeEnabled();
  });

  it("closes on Escape without sending a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderList();
    const input = await openRename("Alpha");

    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("closes without a request when the title did not change", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderList();
    await openRename("Alpha");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("updates the row after the server confirms the new title", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, title: "Renamed" }));
    vi.stubGlobal("fetch", fetchMock);
    renderList();
    const input = await openRename("Alpha");

    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("button", { name: "Manage conversation: Renamed" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toBe(`/api/sessions/session-a/title?cwd=${encodeURIComponent(cwd)}`);
  });

  it("keeps the dialog, the typed title and the error when saving fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: false, error: "boom" }, 500)));
    renderList();
    const input = await openRename("Alpha");

    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("boom");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("Renamed");
    expect(screen.getByRole("button", { name: "Manage conversation: Alpha" })).toBeInTheDocument();
  });

  it("disables only the regenerating session while its title request is pending", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    renderList();

    const menu = await openMenu("Alpha");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" }));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    const pendingMenu = await openMenu("Alpha");
    const pendingItem = within(pendingMenu).getByRole("menuitem", { name: "Regenerate title with AI" });
    expect(pendingItem).toHaveAttribute("aria-disabled", "true");
    expect(pendingItem.querySelector(".animate-spin")).not.toBeNull();
    fireEvent.keyDown(pendingMenu, { key: "Escape" });

    const otherMenu = await openMenu("Beta");
    expect(within(otherMenu).getByRole("menuitem", { name: "Regenerate title with AI" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("disables regenerate for the running session only", async () => {
    vi.stubGlobal("fetch", vi.fn());
    useRuntimeStore.setState({ activeSessionId: "session-a", working: true });
    renderList();

    const menu = await openMenu("Alpha");
    expect(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(menu, { key: "Escape" });

    const otherMenu = await openMenu("Beta");
    expect(within(otherMenu).getByRole("menuitem", { name: "Regenerate title with AI" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("shows the title the regeneration produced", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, title: "AlphaFold structural analysis", revision: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    renderList();

    const menu = await openMenu("Alpha");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" }));

    expect(await screen.findByRole("button", { name: "Manage conversation: AlphaFold structural analysis" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST" });
  });

  it("keeps the generating indicator on the row after the menu closes", async () => {
    let release!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { release = done; })));
    renderList();

    const menu = await openMenu("Alpha");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" }));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    // The menu is gone, the request is not: the row still says so.
    expect(screen.getByText("Generating title").closest("[role=status]")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manage conversation: Alpha" })).toBeInTheDocument();

    release(jsonResponse({ ok: true, title: "AlphaFold", revision: 1 }));
    await waitFor(() => expect(screen.queryByText("Generating title")).not.toBeInTheDocument());
    expect(await screen.findByRole("button", { name: "Manage conversation: AlphaFold" })).toBeInTheDocument();
  });

  it("drops the generating indicator on failure and keeps the old title", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: false, error: "boom" }, 500)));
    renderList();

    const menu = await openMenu("Alpha");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" }));

    await waitFor(() => expect(screen.queryByText("Generating title")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Manage conversation: Alpha" })).toBeInTheDocument();
    expect(await screen.findByText("Unable to generate a title")).toBeInTheDocument();
  });

  it("ends a cancelled regeneration silently", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, title: null, superseded: true })));
    renderList();

    const menu = await openMenu("Alpha");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" }));

    await waitFor(() => expect(screen.queryByText("Generating title")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Manage conversation: Alpha" })).toBeInTheDocument();
    expect(screen.queryByText("Unable to generate a title")).not.toBeInTheDocument();
  });

  it("sends one rename request when Enter is pressed twice while saving", async () => {
    let release!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((done) => { release = done; }));
    vi.stubGlobal("fetch", fetchMock);
    renderList();
    const input = await openRename("Alpha");

    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(input).toBeDisabled();

    release(jsonResponse({ ok: true, title: "Renamed" }));
    expect(await screen.findByRole("button", { name: "Manage conversation: Renamed" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("mounts zero closed menus at rest and keeps trigger DOM identity across open and Escape close", async () => {
    vi.stubGlobal("fetch", vi.fn());
    renderList();

    expect(screen.queryByRole("menu")).toBeNull();
    const triggerBefore = screen.getByRole("button", { name: "Manage conversation: Alpha" });
    expect(triggerBefore).toHaveAttribute("aria-haspopup", "menu");
    expect(triggerBefore).toHaveAttribute("aria-expanded", "false");

    triggerBefore.focus();
    fireEvent.keyDown(triggerBefore, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(triggerBefore).toHaveAttribute("aria-expanded", "true");
    expect(within(menu).getByRole("menuitem", { name: "Rename conversation" })).toHaveFocus();

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(within(menu).getByRole("menuitem", { name: "Regenerate title with AI" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "End" });
    expect(within(menu).getByRole("menuitem", { name: "Delete conversation" })).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Home" });
    expect(within(menu).getByRole("menuitem", { name: "Rename conversation" })).toHaveFocus();

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const triggerAfter = screen.getByRole("button", { name: "Manage conversation: Alpha" });
    expect(triggerAfter).toBe(triggerBefore);
    await waitFor(() => expect(triggerAfter).toHaveFocus());
  });

  it("closes the shared menu automatically if the active session is removed", async () => {
    vi.stubGlobal("fetch", vi.fn());
    renderList();

    await openMenu("Alpha");
    expect(screen.getByRole("menu")).toBeInTheDocument();

    act(() => {
      useRuntimeStore.setState({
        sessions: [{ id: "session-b", cwd, name: "Beta" }],
      });
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("closes the shared menu when the active session is filtered out by query or title change", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const view = renderList("");

    await openMenu("Alpha");
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // Filter out Alpha via search query without removing it from store sessions.
    view.rerender(
      <MemoryRouter initialEntries={["/elsewhere"]}>
        <FeedbackProvider>
          <WorkspaceSessionList cwd={cwd} query="Beta" />
          <LocationProbe />
        </FeedbackProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // Open menu on Beta while filtered, then change Beta's title so it no longer matches "Beta".
    await openMenu("Beta");
    expect(screen.getByRole("menu")).toBeInTheDocument();
    act(() => {
      useRuntimeStore.setState({
        sessions: [
          { id: "session-a", cwd, name: "Alpha" },
          { id: "session-b", cwd, name: "Gamma" },
        ],
      });
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("clears pointer suppression on pointercancel or drag-away and supports Tab/Shift+Tab dismissal", async () => {
    vi.stubGlobal("fetch", vi.fn());
    renderList();

    const trigger = screen.getByRole("button", { name: "Manage conversation: Alpha" });
    await openMenu("Alpha");
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // Simulate pointerdown on the open trigger followed by pointercancel (no click).
    fireEvent.pointerDown(trigger, { pointerId: 1 });
    fireEvent.pointerCancel(window, { pointerId: 1 });
    // Close via Escape to mimic light-dismiss having closed it, then verify the
    // very next click is NOT swallowed.
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(trigger);
    expect(await screen.findByRole("menu")).toBeInTheDocument();

    // Simulate pointerdown followed by pointerup outside without a click (drag-away).
    fireEvent.pointerDown(trigger, { pointerId: 2 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu");

    // Tab and Shift+Tab close the menu without trapping focus.
    fireEvent.keyDown(menu, { key: "Tab" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(trigger);
    const reopened = await screen.findByRole("menu");
    fireEvent.keyDown(reopened, { key: "Tab", shiftKey: true });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});
