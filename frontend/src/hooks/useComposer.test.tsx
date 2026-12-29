import { EMPTY_COMPOSER_DRAFT } from "../lib/conversation/composer-document";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { useComposer } from "./useComposer";
import { saveSteerRequest } from "../lib/client/prompt-request-cache";
import { useRuntimeStore } from "../lib/agent-runtime";
import { injectWorkspaceReferences } from "../lib/files";
import { apiRequest } from "../lib/client/api";
import { useUiStore } from "../lib/ui";
import type { ResearchStarter } from "../components/conversation/ResearchModePicker";

const { navigateMock, locationMock } = vi.hoisted(() => ({
  navigateMock: vi.fn(),
  locationMock: { key: "blank", pathname: "/workspace/w", state: null as { blankDraftKey?: string } | null },
}));

vi.mock("react-router-dom", () => ({
  useLocation: () => locationMock,
  useNavigate: () => navigateMock,
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});
vi.mock("../components/feedback/feedback-context", () => ({ useFeedback: () => ({ toast: vi.fn() }) }));
vi.mock("../lib/client/api", () => ({ apiRequest: vi.fn(async () => undefined) }));
vi.mock("../lib/files", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/files")>(),
  injectWorkspaceReferences: vi.fn((message: string) => message),
}));

const sessionDraftKey = "/w\0s1";
const blankDraftKey = "/w\0\0blank";

function Harness({
  onSend,
  researchMode,
  conversationKey = null,
  configuringModel,
}: {
  configuringModel?: boolean;
  onSend?: () => void;
  researchMode?: ResearchStarter | null;
  conversationKey?: string | null;
}) {
  const [mode, setMode] = useState(researchMode ?? null);
  const composer = useComposer({
    cwd: "/w",
    conversationKey,
    selectedModel: "m",
    configuringModel,
    research: {
      mode, setMode,
    },
    onSend,
  });
  return <button type="button" onClick={() => void composer.handleSend()}>send</button>;
}

beforeEach(() => {
  vi.mocked(apiRequest).mockClear();
  navigateMock.mockClear();
  locationMock.key = "blank";
  locationMock.state = null;
  useUiStore.setState({ workspaceReferences: [] });
  useRuntimeStore.setState({
    working: false,
    activeSessionId: null,
    composerDrafts: {},
    model: "m",
    sendPrompt: vi.fn(async (): Promise<string | null> => null),
  });
});

afterEach(() => {
  cleanup();
});

function renderPendingComposer() {
  let rejectSend!: (error: Error) => void;
  const sendPrompt = vi.fn(() => new Promise<string | null>((_resolve, reject) => { rejectSend = reject; }));
  useRuntimeStore.setState({ sendPrompt });
  const hook = renderHook(() => useComposer({ cwd: "/w", conversationKey: "s1", selectedModel: "m", research: { mode: null, setMode: () => undefined } }));
  act(() => {
    hook.result.current.setInput("@data/protein.csv original");
    hook.result.current.setEntities([{ id: "protein", kind: "reference", start: 0, end: 17, reference: { cwd: "/w", path: "data/protein.csv", name: "protein.csv", isDir: false } }]);
    hook.result.current.setFiles([new File(["original"], "original.txt")]);
    useUiStore.getState().addWorkspaceReference({ cwd: "/w", conversationKey: "s1", path: "data/old.csv", name: "old.csv", isDir: false });
  });
  return { ...hook, sendPrompt, rejectSend: () => rejectSend(new Error("prompt rejected")) };
}

describe("useComposer failed-send ownership", () => {
  it.each([false, true])("leaves new literal reference text untouched with new attachments=%s after rejection", async (attachNewFile) => {
    const { result, sendPrompt, rejectSend } = renderPendingComposer();
    act(() => { void result.current.handleSend(); });
    expect(sendPrompt.mock.calls[0]).toEqual(["@data/protein.csv original\n\n[Attached files: original.txt]"]);
    expect(result.current.input).toBe("");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files).toEqual([]);
    act(() => {
      result.current.setInput("@data/protein.csv new");
      if (attachNewFile) result.current.setFiles([new File(["new"], "new.txt")]);
    });
    await act(async () => { rejectSend(); });
    expect(result.current.input).toBe("@data/protein.csv new");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files.map((file) => file.name)).toEqual(attachNewFile ? ["new.txt"] : []);
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
  });

  it.each(["draft", "runtime draft", "entities", "attachments", "references"])("does not restore after new %s were added and removed", async (changed) => {
    const { result, sendPrompt, rejectSend } = renderPendingComposer();
    act(() => { void result.current.handleSend(); });
    expect(sendPrompt.mock.calls[0]).toEqual(["@data/protein.csv original\n\n[Attached files: original.txt]"]);
    act(() => {
      if (changed === "draft") { result.current.setInput("new"); result.current.setInput(""); }
      if (changed === "runtime draft") { useRuntimeStore.getState().setDraft("new", sessionDraftKey); useRuntimeStore.getState().setDraft("", sessionDraftKey); }
      if (changed === "entities") { result.current.setEntities([{ id: "new", kind: "mention", name: "worker", start: 0, end: 7 }]); result.current.setEntities([]); }
      if (changed === "attachments") { result.current.setFiles([new File(["new"], "new.txt")]); result.current.setFiles([]); }
      if (changed === "references") { useUiStore.getState().addWorkspaceReference({ cwd: "/w", conversationKey: "s1", path: "data/new.csv", name: "new.csv", isDir: false }); useUiStore.getState().clearWorkspaceReferences("/w", "s1"); }
    });
    await act(async () => { rejectSend(); });
    expect(result.current.input).toBe("");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files).toEqual([]);
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
  });

  it("keeps references added to the new draft separate from the failed send", async () => {
    const { result, sendPrompt, rejectSend } = renderPendingComposer();
    act(() => { void result.current.handleSend(); });
    expect(sendPrompt.mock.calls[0]).toEqual(["@data/protein.csv original\n\n[Attached files: original.txt]"]);
    act(() => { useUiStore.getState().addWorkspaceReference({ cwd: "/w", conversationKey: "s1", path: "data/new.csv", name: "new.csv", isDir: false }); });
    await act(async () => { rejectSend(); });
    expect(result.current.input).toBe("");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files).toEqual([]);
    expect(useUiStore.getState().workspaceReferences).toEqual([{ cwd: "/w", conversationKey: "s1", path: "data/new.csv", name: "new.csv", isDir: false }]);
  });

  it("does not restore after the runtime leaves and returns to the same session before rendering", async () => {
    useRuntimeStore.setState({ activeSessionId: "s1" });
    const { result, sendPrompt, rejectSend } = renderPendingComposer();
    act(() => { void result.current.handleSend(); });
    expect(sendPrompt.mock.calls[0]).toEqual(["@data/protein.csv original\n\n[Attached files: original.txt]"]);
    act(() => { useRuntimeStore.setState({ activeSessionId: "s2" }); useRuntimeStore.setState({ activeSessionId: "s1" }); });
    await act(async () => { rejectSend(); });
    expect(result.current.input).toBe("");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files).toEqual([]);
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
  });

  it("restores an untouched draft when its first send adopts a runtime session", async () => {
    const { result, sendPrompt, rejectSend } = renderPendingComposer();
    act(() => { void result.current.handleSend(); });
    expect(sendPrompt.mock.calls[0]).toEqual(["@data/protein.csv original\n\n[Attached files: original.txt]"]);
    act(() => { useRuntimeStore.setState({ activeSessionId: "s1" }); });
    await act(async () => { rejectSend(); });
    expect(result.current.input).toBe("@data/protein.csv original");
    expect(result.current.entities).toEqual([{ id: "protein", kind: "reference", start: 0, end: 17, reference: { cwd: "/w", path: "data/protein.csv", name: "protein.csv", isDir: false } }]);
    expect(result.current.files.map((file) => file.name)).toEqual(["original.txt"]);
    expect(useUiStore.getState().workspaceReferences).toEqual([{ cwd: "/w", conversationKey: "s1", path: "data/old.csv", name: "old.csv", isDir: false }]);
  });

  it("restores the whole untouched draft so it can be retried", async () => {
    const { result, sendPrompt, rejectSend } = renderPendingComposer();
    act(() => { void result.current.handleSend(); });
    expect(result.current.input).toBe("");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files).toEqual([]);
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
    await act(async () => { rejectSend(); });
    expect(result.current.input).toBe("@data/protein.csv original");
    expect(result.current.entities).toEqual([{ id: "protein", kind: "reference", start: 0, end: 17, reference: { cwd: "/w", path: "data/protein.csv", name: "protein.csv", isDir: false } }]);
    expect(result.current.files.map((file) => file.name)).toEqual(["original.txt"]);
    expect(useUiStore.getState().workspaceReferences).toEqual([{ cwd: "/w", conversationKey: "s1", path: "data/old.csv", name: "old.csv", isDir: false }]);
    act(() => { void result.current.handleSend(); });
    expect(sendPrompt.mock.calls).toEqual([["@data/protein.csv original\n\n[Attached files: original.txt]"], ["@data/protein.csv original\n\n[Attached files: original.txt]"]]);
    await act(async () => { rejectSend(); });
  });
});

describe("useComposer onSend", () => {
  it("shows and consumes only references owned by the current conversation", async () => {
    const sendPrompt = vi.fn(async (): Promise<string | null> => "s1");
    useRuntimeStore.setState({ sendPrompt, composerDrafts: { [sessionDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "compare" } } });
    useUiStore.setState({ workspaceReferences: [
      { cwd: "/w", conversationKey: "s1", path: "data/a.csv", name: "a.csv", isDir: false },
      { cwd: "/w", conversationKey: "s2", path: "data/b.csv", name: "b.csv", isDir: false },
    ] });
    const { result } = renderHook(() => useComposer({ cwd: "/w", conversationKey: "s1", selectedModel: "m", research: { mode: null, setMode: () => undefined } }));

    expect(result.current.workspaceReferences.map((reference) => reference.path)).toEqual(["data/a.csv"]);
    await act(async () => { await result.current.handleSend(); });
    expect(useUiStore.getState().workspaceReferences).toEqual([
      { cwd: "/w", conversationKey: "s2", path: "data/b.csv", name: "b.csv", isDir: false },
    ]);
  });

  it("accepts an internal file-tree drop as a workspace reference without uploading", () => {
    const { result } = renderHook(() => useComposer({ cwd: "/w", selectedModel: "m", research: { mode: null, setMode: () => undefined } }));
    const reference = { cwd: "/w", path: "data/report.csv", name: "report.csv", isDir: false };
    const event = {
      preventDefault: vi.fn(),
      dataTransfer: {
        files: [] as unknown as FileList,
        getData: (type: string) => type === "application/x-pi-science-workspace-reference" ? JSON.stringify(reference) : "",
      },
    } as unknown as React.DragEvent;

    act(() => result.current.handleDrop(event));

    expect(useUiStore.getState().workspaceReferences).toEqual([{ ...reference, conversationKey: blankDraftKey }]);
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it("requests plan review for just the selected turn", async () => {
    const sendPrompt = vi.mocked(useRuntimeStore.getState().sendPrompt);
    const { result } = renderHook(() => useComposer({ cwd: "/w", conversationKey: "s1", selectedModel: "m", research: { mode: null, setMode: () => undefined } }));
    act(() => {
      result.current.setInput("Compare two groups");
      result.current.setReviewPlan(true);
    });
    await act(() => result.current.handleSend());
    expect(sendPrompt).toHaveBeenLastCalledWith("/plan\nCompare two groups");
    expect(result.current.reviewPlan).toBe(false);
    act(() => result.current.setInput("Summarize the results"));
    await act(() => result.current.handleSend());
    expect(sendPrompt).toHaveBeenLastCalledWith("Summarize the results");
  });
  it("retains the prompt while a session model change is still being committed", async () => {
    const sendPrompt = vi.fn(async (): Promise<string | null> => null);
    useRuntimeStore.setState({ composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "hello" } }, sendPrompt });
    render(<Harness configuringModel />);
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]?.value ?? "").toBe("hello");
  });
  it("fires onSend once right before a real message is dispatched", async () => {
    const onSend = vi.fn();
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "hello" } }, sendPrompt });
    render(<Harness onSend={onSend} />);

    fireEvent.click(screen.getByRole("button", { name: "send" }));

    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("hello"));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("does not fire onSend for slash commands that never dispatch a message", async () => {
    const onSend = vi.fn();
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    useRuntimeStore.setState({ composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "/compact" } }, activeSessionId: "s1", sendPrompt });
    render(<Harness onSend={onSend} />);

    fireEvent.click(screen.getByRole("button", { name: "send" }));

    await vi.waitFor(() => expect(apiRequest).toHaveBeenCalled());
    expect(onSend).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("does not fire onSend for the /export slash command (opens download window only)", async () => {
    const onSend = vi.fn();
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => null);
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      useRuntimeStore.setState({ composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "/export jsonl" } }, activeSessionId: "s1", sendPrompt });
      render(<Harness onSend={onSend} />);

      fireEvent.click(screen.getByRole("button", { name: "send" }));

      await vi.waitFor(() => expect(openSpy).toHaveBeenCalled());
      expect(openSpy.mock.calls[0][0]).toContain("/api/sessions/s1/export");
      expect(openSpy.mock.calls[0][0]).toContain("format=jsonl");
      expect(onSend).not.toHaveBeenCalled();
      expect(sendPrompt).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }
  });

  it("fires onSend before sendPrompt dispatches the message", async () => {
    const order: string[] = [];
    const onSend = vi.fn(() => { order.push("onSend"); });
    const sendPrompt = vi.fn(async (_message: string): Promise<string | null> => { order.push("sendPrompt"); return null; });
    useRuntimeStore.setState({ composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "hello" } }, sendPrompt });
    render(<Harness onSend={onSend} />);

    fireEvent.click(screen.getByRole("button", { name: "send" }));

    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled());
    expect(order).toEqual(["onSend", "sendPrompt"]);
  });

  it("dispatches research through the skill in the normal conversation", async () => {
    const onSend = vi.fn(); const sendPrompt = vi.fn(async () => null);
    useRuntimeStore.setState({ composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "Explore evidence" } }, sendPrompt });
    render(<Harness onSend={onSend} researchMode="research_loop" />);
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("/skill:auto-research [Workflow: research_loop]\nExplore evidence"));
    expect(onSend).toHaveBeenCalledOnce();
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it("uses the research starter only for the first message in an existing session", async () => {
    const sendPrompt = vi.fn(async () => "s1");
    useRuntimeStore.setState({ activeSessionId: "s1", composerDrafts: { [sessionDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "Explore evidence" } }, sendPrompt });
    render(<Harness conversationKey="s1" researchMode="research_loop" />);
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("/skill:auto-research [Workflow: research_loop]\nExplore evidence"));
    act(() => useRuntimeStore.getState().setDraft("Explain the result", sessionDraftKey));
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenLastCalledWith("Explain the result"));
    expect(sendPrompt).toHaveBeenCalledTimes(2);
  });

  it("restores the research starter when a failed dispatch restores its draft", async () => {
    const sendPrompt = vi.fn().mockRejectedValueOnce(new Error("rejected")).mockResolvedValue("s1");
    useRuntimeStore.setState({ activeSessionId: "s1", composerDrafts: { [sessionDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "Explore evidence" } }, sendPrompt });
    render(<Harness conversationKey="s1" researchMode="research_loop" />);
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(useRuntimeStore.getState().composerDrafts[sessionDraftKey]?.value).toBe("Explore evidence"));
    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(2));
    expect(sendPrompt).toHaveBeenLastCalledWith("/skill:auto-research [Workflow: research_loop]\nExplore evidence");
  });

  it("does not refill the composer after the user moves to another conversation", async () => {
    let fail!: (error: Error) => void;
    const sendPrompt = vi.fn(() => new Promise<string | null>((_resolve, reject) => { fail = reject; }));
    useRuntimeStore.setState({ cwd: "/w", composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "hello" } }, sendPrompt });
    const { rerender } = render(<Harness conversationKey={null} />);

    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("hello"));

    // The user opens another conversation while the send is in flight. Its clearing effect
    // empties the composer, and the late failure must not put the old draft back.
    rerender(<Harness conversationKey="s2" />);
    await vi.waitFor(() => expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]?.value ?? "").toBe(""));
    await act(async () => { fail(new Error("prompt rejected")); });
    await vi.waitFor(() => expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]?.value ?? "").toBe(""));
  });

  it("does not pull the user back to a session created for a send they left", async () => {
    let finish!: (value: string) => void;
    const sendPrompt = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    useRuntimeStore.setState({ cwd: "/w", composerDrafts: { [blankDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "hello" } }, sendPrompt });
    const { rerender } = render(<Harness conversationKey={null} />);

    fireEvent.click(screen.getByRole("button", { name: "send" }));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("hello"));

    rerender(<Harness conversationKey="s2" />);
    await act(async () => { finish("created-session"); });
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe("useComposer running send", () => {
  function renderRunningComposer() {
    const sendSteer = vi.fn(async () => undefined);
    const enqueueMessage = vi.fn(async () => undefined);
    useRuntimeStore.setState({ activeSessionId: "s1", working: true, composerDrafts: { [sessionDraftKey]: { ...EMPTY_COMPOSER_DRAFT, value: "keep going" } }, sendSteer, enqueueMessage });
    const hook = renderHook(() =>
      useComposer({
        cwd: "/w",
        conversationKey: "s1",
        selectedModel: "m",
        research: { mode: null, setMode: () => undefined },
      }),
    );
    const key = (overrides: Partial<Record<"metaKey" | "ctrlKey" | "shiftKey", boolean>> = {}) =>
      ({
        key: "Enter",
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        preventDefault: vi.fn(),
        nativeEvent: {},
        ...overrides,
      }) as unknown as React.KeyboardEvent;
    return { ...hook, sendSteer, enqueueMessage, key };
  }

  it("queues a plain Enter and delivers immediately only on Cmd/Ctrl+Enter", async () => {
    const { result, sendSteer, enqueueMessage, key } = renderRunningComposer();
    act(() => result.current.handleKeyDown(key()));
    await vi.waitFor(() => expect(enqueueMessage).toHaveBeenCalledWith("keep going"));
    expect(sendSteer).not.toHaveBeenCalled();
    act(() => result.current.setInput("deliver this now"));
    act(() => result.current.handleKeyDown(key({ metaKey: true })));
    await vi.waitFor(() => expect(sendSteer).toHaveBeenCalledWith("deliver this now", expect.any(String)));
    expect(enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it("requires an explicit recovery action to reuse a prior Steer ID", async () => {
    const { result, sendSteer, enqueueMessage, key } = renderRunningComposer();
    saveSteerRequest("/w", "s1", "original-id", "keep going");
    act(() => result.current.handleKeyDown(key()));
    await vi.waitFor(() => expect(enqueueMessage).toHaveBeenCalledWith("keep going"));
    expect(sendSteer).not.toHaveBeenCalled();
    act(() => result.current.setInput("keep going"));
    await act(async () => result.current.handleSend({ steerRecoveryId: "original-id" }));
    expect(sendSteer).toHaveBeenCalledWith("keep going", "original-id");
  });

  it("sends a new idle Prompt when its text matches an older Steer", async () => {
    const { result, sendSteer, key } = renderRunningComposer();
    const sendPrompt = vi.fn(async () => "s1");
    act(() => useRuntimeStore.setState({ working: false, sendPrompt }));
    saveSteerRequest("/w", "s1", "older-id", "keep going");
    act(() => result.current.handleKeyDown(key()));
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledWith("keep going"));
    expect(sendSteer).not.toHaveBeenCalled();
  });

  it("keeps the draft when an immediate delivery loses the running turn", async () => {
    const { result, sendSteer, enqueueMessage, key } = renderRunningComposer();
    sendSteer.mockRejectedValueOnce(Object.assign(new Error("not running"), { code: "not_running" }));
    act(() => result.current.setInput("too late"));
    act(() => result.current.handleKeyDown(key({ ctrlKey: true })));
    await vi.waitFor(() => expect(sendSteer).toHaveBeenCalledWith("too late", expect.any(String)));
    expect(enqueueMessage).not.toHaveBeenCalled();
    expect(useRuntimeStore.getState().composerDrafts[sessionDraftKey]?.value).toBe("too late");
  });
});

describe("useComposer draft identity", () => {
  function renderDraft(cwd = "/w", conversationKey: string | null = "s1") {
    return renderHook((params: { cwd: string; conversationKey: string | null }) => useComposer({
      ...params,
      selectedModel: "m",
      research: { mode: null, setMode: () => undefined },
    }), { initialProps: { cwd, conversationKey } });
  }

  function pickFile(composer: ReturnType<typeof useComposer>, file: File) {
    const target = { files: [file], value: file.name };
    composer.handleFilePick({ target } as unknown as React.ChangeEvent<HTMLInputElement>);
  }

  it("adopts the next draft and its pending upload when the first prompt creates a session", async () => {
    let acknowledge!: (id: string) => void;
    const sendPrompt = vi.fn(() => new Promise<string>((resolve) => { acknowledge = resolve; }));
    useRuntimeStore.setState({ sendPrompt });
    const { result, rerender } = renderDraft("/w", null);
    act(() => result.current.setInput("first message"));
    await act(async () => { await result.current.handleSend(); });
    expect(sendPrompt).toHaveBeenCalledWith("first message");

    const received = new File(["ready"], "ready.txt");
    const uploading = new File(["pending"], "pending.txt");
    const entities: ReturnType<typeof useComposer>["entities"] = [
      { kind: "mention", id: "worker", name: "worker", start: 0, end: 7 },
    ];
    let finishUpload!: () => void;
    vi.mocked(apiRequest).mockImplementationOnce(() => new Promise((resolve) => {
      finishUpload = () => resolve(undefined);
    }));
    act(() => {
      result.current.setInput("@worker next message");
      result.current.setEntities(entities);
      result.current.setFiles([received]);
      pickFile(result.current, uploading);
    });

    await act(async () => { acknowledge("s1"); });
    expect(navigateMock).toHaveBeenCalledWith("/workspace/%2Fw/session/s1", { replace: true });
    expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]).toBeUndefined();

    rerender({ cwd: "/w", conversationKey: "s1" });
    expect(result.current.input).toBe("@worker next message");
    expect(result.current.entities).toEqual(entities);
    expect(result.current.files).toEqual([received]);
    await act(async () => { finishUpload(); });
    expect(result.current.files).toEqual([received, uploading]);
    expect(useRuntimeStore.getState().composerDrafts[sessionDraftKey]?.uploads).toEqual([]);
    expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]).toBeUndefined();
  });

  it("preserves both route entries when the new session already has its own draft", async () => {
    let acknowledge!: (id: string) => void;
    useRuntimeStore.setState({
      sendPrompt: () => new Promise<string>((resolve) => { acknowledge = resolve; }),
    });
    const { result, rerender } = renderDraft("/w", null);
    act(() => result.current.setInput("first message"));
    await act(async () => { await result.current.handleSend(); });
    act(() => {
      result.current.setInput("next message on blank route");
      useRuntimeStore.getState().setDraft("existing session draft", sessionDraftKey);
    });

    await act(async () => { acknowledge("s1"); });
    expect(navigateMock).toHaveBeenCalledWith("/workspace/%2Fw/session/s1", { replace: false });
    rerender({ cwd: "/w", conversationKey: "s1" });
    expect(result.current.input).toBe("existing session draft");
    rerender({ cwd: "/w", conversationKey: null });
    expect(result.current.input).toBe("next message on blank route");
  });

  it("keeps later edits and a pending attachment when compact completes", async () => {
    useRuntimeStore.setState({ activeSessionId: "s1" });
    const { result } = renderDraft();
    let finishCompact!: () => void;
    let finishUpload!: () => void;
    vi.mocked(apiRequest)
      .mockImplementationOnce(() => new Promise((resolve) => { finishCompact = () => resolve(undefined); }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishUpload = () => resolve(undefined); }));
    act(() => result.current.setInput("/compact"));
    let command!: Promise<void>;
    act(() => { command = result.current.handleSend(); });
    expect(apiRequest).toHaveBeenCalledWith("/api/sessions/s1/compact?cwd=%2Fw", { method: "POST" });

    const file = new File(["attachment"], "next.txt");
    const entity = { kind: "mention", id: "worker", name: "worker", start: 0, end: 7 } as const;
    act(() => {
      result.current.setInput("@worker next message");
      result.current.setEntities([entity]);
      pickFile(result.current, file);
    });
    await act(async () => { finishCompact(); await command; });
    expect(result.current.input).toBe("@worker next message");
    expect(result.current.entities).toEqual([entity]);
    await act(async () => { finishUpload(); });
    expect(result.current.files).toEqual([file]);
    expect(useRuntimeStore.getState().sendPrompt).not.toHaveBeenCalled();
  });

  it.each([false, true])("adopts independent reference chips after the first ACK (text=%s)", async (withText) => {
    let acknowledge!: (id: string) => void;
    const sendPrompt = vi.fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { acknowledge = resolve; }))
      .mockResolvedValue(null);
    useRuntimeStore.setState({ sendPrompt });
    const { result, rerender } = renderDraft("/w", null);
    act(() => result.current.setInput("first message"));
    await act(async () => { await result.current.handleSend(); });

    const reference = { cwd: "/w", path: "data/next.csv", name: "next.csv", isDir: false };
    const drop = {
      preventDefault: vi.fn(),
      dataTransfer: {
        files: [],
        getData: (type: string) => type === "application/x-pi-science-workspace-reference" ? JSON.stringify(reference) : "",
      },
    } as unknown as React.DragEvent;
    act(() => {
      result.current.handleDrop(drop);
      if (withText) result.current.setInput("next message");
    });
    if (!withText) expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]).toBeUndefined();

    await act(async () => { acknowledge("s1"); });
    expect(navigateMock).toHaveBeenCalledWith("/workspace/%2Fw/session/s1", { replace: true });
    rerender({ cwd: "/w", conversationKey: "s1" });
    expect(result.current.input).toBe(withText ? "next message" : "");
    expect(result.current.workspaceReferences).toEqual([{ ...reference, conversationKey: "s1" }]);
    await act(async () => { await result.current.handleSend(); });
    expect(injectWorkspaceReferences).toHaveBeenLastCalledWith(
      withText ? "next message" : "",
      [{ ...reference, conversationKey: "s1" }],
    );
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
  });

  it("isolates chips between different blank history entries in the same workspace", () => {
    const { result, rerender } = renderDraft("/w", null);
    const reference = { cwd: "/w", path: "data/a.csv", name: "a.csv", isDir: false };
    act(() => useUiStore.getState().addWorkspaceReference({ ...reference, conversationKey: blankDraftKey }));
    expect(result.current.workspaceReferences).toHaveLength(1);

    locationMock.key = "another-blank";
    rerender({ cwd: "/w", conversationKey: null });
    expect(result.current.workspaceReferences).toEqual([]);
    act(() => useUiStore.getState().clearWorkspaceReferences("/w", "/w\0\0another-blank"));
    locationMock.key = "blank";
    rerender({ cwd: "/w", conversationKey: null });
    expect(result.current.workspaceReferences).toEqual([{ ...reference, conversationKey: blankDraftKey }]);
  });

  it("restores the saved blank draft when an auxiliary page returns", () => {
    const source = "/w\0\0source";
    useRuntimeStore.setState({
      composerDrafts: { [source]: { ...EMPTY_COMPOSER_DRAFT, value: "saved draft" } },
    });
    locationMock.state = { blankDraftKey: source };
    const { result } = renderDraft("/w", null);
    expect(result.current.input).toBe("saved draft");
    expect(useRuntimeStore.getState().composerDrafts[source]?.value).toBe("saved draft");
    expect(useRuntimeStore.getState().composerDrafts[blankDraftKey]).toBeUndefined();
  });

  it("shares the Files page handoff only with its return draft", () => {
    const source = "/w\0\0files-page";
    const reference = { cwd: "/w", path: "data/a.csv", name: "a.csv", isDir: false };
    const unrelated = { ...reference, conversationKey: "another-session" };
    useUiStore.getState().addWorkspaceReference({ ...reference, conversationKey: source });
    useUiStore.getState().addWorkspaceReference(unrelated);
    locationMock.state = { blankDraftKey: source };
    const { result } = renderDraft("/w", null);
    expect(result.current.workspaceReferences).toEqual([{ ...reference, conversationKey: source }]);
    expect(useUiStore.getState().workspaceReferences).toEqual([
      { ...reference, conversationKey: source }, unrelated,
    ]);
  });

  it("preserves both reference sets when the new session already has chips", async () => {
    let acknowledge!: (id: string) => void;
    useRuntimeStore.setState({
      sendPrompt: () => new Promise<string>((resolve) => { acknowledge = resolve; }),
    });
    const { result, rerender } = renderDraft("/w", null);
    act(() => result.current.setInput("first message"));
    await act(async () => { await result.current.handleSend(); });
    act(() => {
      useUiStore.getState().addWorkspaceReference({ cwd: "/w", conversationKey: blankDraftKey, path: "blank.csv", name: "blank.csv", isDir: false });
      useUiStore.getState().addWorkspaceReference({ cwd: "/w", conversationKey: "s1", path: "existing.csv", name: "existing.csv", isDir: false });
    });

    await act(async () => { acknowledge("s1"); });
    expect(navigateMock).toHaveBeenCalledWith("/workspace/%2Fw/session/s1", { replace: false });
    rerender({ cwd: "/w", conversationKey: "s1" });
    expect(result.current.workspaceReferences.map((ref) => ref.path)).toEqual(["existing.csv"]);
    rerender({ cwd: "/w", conversationKey: null });
    expect(result.current.workspaceReferences.map((ref) => ref.path)).toEqual(["blank.csv"]);
  });

  it("restores both structured bindings and attachments after A → B → A", () => {
    const { result, rerender } = renderDraft();
    const attachment = new File(["sheet"], "sheet.txt");
    const entities: ReturnType<typeof useComposer>["entities"] = [
      { id: "worker", kind: "mention", name: "worker", start: 0, end: 7 },
      {
        id: "sheet", kind: "reference", start: 8, end: 18,
        reference: { cwd: "/w", path: "sheet.txt", name: "sheet.txt", isDir: false },
      },
    ];
    act(() => {
      result.current.setInput("@worker @sheet.txt");
      result.current.setEntities(entities);
      result.current.setFiles([attachment]);
    });

    rerender({ cwd: "/w", conversationKey: "s2" });
    expect(result.current.input).toBe("");
    expect(result.current.entities).toEqual([]);
    expect(result.current.files).toEqual([]);
    act(() => result.current.setInput("B's own draft"));

    rerender({ cwd: "/w", conversationKey: "s1" });
    expect(result.current.input).toBe("@worker @sheet.txt");
    expect(result.current.entities).toEqual(entities);
    expect(result.current.mentions).toEqual([{ id: "worker", name: "worker", start: 0, end: 7 }]);
    expect(result.current.files).toEqual([attachment]);
  });

  it.each(["session", "blank workspace"] as const)("keeps a late upload on its originating %s draft", async (scope) => {
    const conversationKey = scope === "session" ? "s1" : null;
    const { result, rerender } = renderDraft("/w", conversationKey);
    const file = new File(["origin"], "origin.txt");
    let finish!: () => void;
    vi.mocked(apiRequest).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(undefined);
    }));
    act(() => pickFile(result.current, file));

    rerender(scope === "session" ? { cwd: "/w", conversationKey: "s2" } : { cwd: "/other", conversationKey: null });
    act(() => result.current.setInput("destination draft"));
    await act(async () => { finish(); });
    expect(result.current.input).toBe("destination draft");
    expect(result.current.files).toEqual([]);

    rerender({ cwd: "/w", conversationKey });
    expect(result.current.files).toEqual([file]);
  });

  it("keeps a late upload separate after opening a new blank conversation in the same workspace", async () => {
    const { result, rerender } = renderDraft("/w", null);
    const file = new File(["origin"], "origin.txt");
    let finish!: () => void;
    vi.mocked(apiRequest).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(undefined);
    }));
    act(() => pickFile(result.current, file));

    locationMock.key = "new-blank";
    rerender({ cwd: "/w", conversationKey: null });
    await act(async () => { finish(); });
    expect(result.current.files).toEqual([]);

    locationMock.key = "blank";
    rerender({ cwd: "/w", conversationKey: null });
    expect(result.current.files).toEqual([file]);
  });

  it.each(["sent", "cleared"] as const)("does not restore an upload to a %s draft", async (action) => {
    const { result } = renderDraft();
    const file = new File(["stale"], "stale.txt");
    let finish!: () => void;
    vi.mocked(apiRequest).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(undefined);
    }));
    act(() => {
      result.current.setInput("old draft");
      pickFile(result.current, file);
    });
    if (action === "sent") {
      await act(async () => { await result.current.handleSend(); });
      expect(useRuntimeStore.getState().sendPrompt).toHaveBeenCalledWith("old draft");
    } else {
      act(() => result.current.setInput(""));
    }
    act(() => result.current.setInput("new draft"));
    await act(async () => { finish(); });
    expect(result.current.input).toBe("new draft");
    expect(result.current.files).toEqual([]);
  });
});
