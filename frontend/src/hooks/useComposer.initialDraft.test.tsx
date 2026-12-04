import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposer } from "./useComposer";
import { useRuntimeStore } from "../lib/agent-runtime";
import { apiRequest } from "../lib/client/api";

vi.mock("react-router-dom", () => ({
  useLocation: () => ({ key: "blank", pathname: "/workspace/w", state: { initialDraft: "initial draft" } }),
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key }) };
});
vi.mock("../components/feedback/feedback-context", () => ({ useFeedback: () => ({ toast: vi.fn() }) }));
vi.mock("../lib/client/api", () => ({ apiRequest: vi.fn(async () => undefined) }));
vi.mock("../lib/files", () => ({ injectWorkspaceReferences: (message: string) => message }));

function Harness() {
  const composer = useComposer({
    cwd: "/w",
    selectedModel: "m",
    research: { mode: null, setMode: vi.fn() },
    onSend: undefined,
  });
  return <button type="button" onClick={() => void composer.handleSend()}>send</button>;
}

beforeEach(() => {
  vi.mocked(apiRequest).mockClear();
  useRuntimeStore.setState({
    composerDrafts: {},
    working: false,
    activeSessionId: null,
    model: "m",
    sendPrompt: vi.fn(async (): Promise<string | null> => null),
  });
});

afterEach(() => {
  cleanup();
});

describe("useComposer initial draft", () => {
  it("pre-fills the composer draft from location state", async () => {
    render(<Harness />);
    await waitFor(() => expect(useRuntimeStore.getState().composerDrafts["/w\0\0blank"]?.value).toBe("initial draft"));
  });
});