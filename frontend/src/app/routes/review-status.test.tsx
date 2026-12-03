/**
 * Composer review control (B-DL-1).
 *
 * `policy.auto_review` now ships off, so the composer has two states: a manual
 * "Extract memory" button when it is off (and while the policy is still unknown), and a
 * non-busy status badge that links to the knowledge inbox when it is on.
 */

import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

vi.mock("../../components/conversation/ModelControlMenu", () => ({
  ModelControlMenu: () => <div data-testid="model-control" />,
}));

vi.mock("../../components/conversation/SessionExecutionButton", () => ({
  SessionExecutionButton: () => <button type="button" aria-label="Session executions" />,
}));

import { LiveSessionPage } from "./LiveSessionPage";
import { WorkspaceProvider } from "../../lib/workspace";
import { FeedbackContext } from "../../components/feedback/feedback-context";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { queryClient } from "../../lib/client/query-client";
import i18n from "../../i18n";

const CWD = "proj";
const SESSION_ID = "s1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}


const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith("/api/model-selection/catalog")) return jsonResponse({ available_models: [] });
  if (url.includes("/model-selection?")) return jsonResponse({ scope: "session", session_id: SESSION_ID, selection: { model: null, thinking: "off" } });
  if (url.includes("/commands?")) return jsonResponse({ commands: [] });
  return jsonResponse({ error: `unhandled ${(init.method || "GET").toUpperCase()} ${url}` }, 404);
});

function renderPage() {
  return render(
    <QueryClientProvider client={queryClient}>
      <FeedbackContext.Provider value={{ toast: vi.fn(), confirm: async () => true }}>
        <MemoryRouter initialEntries={[`/workspace/${CWD}/session/${SESSION_ID}`]}>
          <Routes>
            <Route path="/workspace/:cwd/session/:sessionId" element={<WorkspaceProvider><LiveSessionPage /></WorkspaceProvider>} />
            <Route path="/workspace/:cwd/memory" element={<div>knowledge inbox</div>} />
          </Routes>
        </MemoryRouter>
      </FeedbackContext.Provider>
    </QueryClientProvider>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  });
  queryClient.clear();
  useUiStore.setState({ inspectorOpen: false, inspectorData: null, workspaceReferences: [] });
  useRuntimeStore.setState({
    composerDrafts: {},
    status: "ready",
    client: null,
    sessions: [{ id: SESSION_ID, cwd: CWD, name: "Session" }],
    activeSessionId: SESSION_ID,
    cwd: CWD,
    thread: { blocks: [], index: {}, loaded: true },
    working: false,
    model: "",
    thinking: "high",
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    compactionEnabled: true,
    compactionThresholdPercent: null,
    pendingInteraction: null,
    fileRevision: 0,
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    sendPrompt: vi.fn(async (): Promise<string | null> => null),
    abort: vi.fn(async () => undefined),
    createNewSession: vi.fn(async () => "s2"),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("renders the composer without a memory extraction action", async () => {
  renderPage();
  await screen.findByRole("button", { name: /send/i });
  expect(screen.queryByRole("button", { name: /extract memory|memory extraction/i })).toBeNull();
});
