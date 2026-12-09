import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { rememberLastConversation } from "../../lib/conversation/last-conversation";
import i18n from "../../i18n";
import { WorkspacePageHeader } from "./WorkspacePage";

function renderHeader(entry: string, backTo?: string) {
  render(<MemoryRouter initialEntries={[entry]}><Routes><Route path="/workspace/:cwd/*" element={<WorkspacePageHeader title="Files" backTo={backTo} />} /></Routes></MemoryRouter>);
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  sessionStorage.clear();
  useRuntimeStore.setState({ cwd: "proj", activeSessionId: null });
});
afterEach(() => cleanup());

it("returns to the source research instead of a filtered runs session", () => {
  rememberLastConversation("proj", "source-research");
  renderHeader("/workspace/proj/runs?session_id=filtered-session");
  expect(screen.getByRole("link", { name: "Back to research" })).toHaveAttribute("href", "/workspace/proj/session/source-research");
});

it("restores the last viewed conversation after a page refresh", () => {
  rememberLastConversation("proj", "remembered-session");
  renderHeader("/workspace/proj/files");
  expect(screen.getByRole("link", { name: "Back to research" })).toHaveAttribute("href", "/workspace/proj/session/remembered-session");
});

it("uses an explicit new-research return from an auxiliary page", () => {
  rememberLastConversation("proj", "remembered-session");
  renderHeader("/workspace/proj/files?conversation=new", "/workspace/proj/new");
  expect(screen.getByRole("link", { name: "Back to research" })).toHaveAttribute("href", "/workspace/proj/new");
});
