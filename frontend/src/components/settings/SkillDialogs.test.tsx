import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SkillChatDialog, SkillEditorDialog } from "./SkillDialogs";
import { useUiStore } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { skillsMutations } from "../../lib/skills/skills-mutations";
import { useWorkspaceSidebar } from "../sidebar/workspace-navigation";
import i18n from "../../i18n";

afterEach(() => {
  cleanup();
  useUiStore.getState().closeSettings();
  vi.restoreAllMocks();
});

it("carries the selected skill scope into the assistant's draft on the shared conversation landing", async () => {
  await i18n.changeLanguage("en");
  useWorkspaceSidebar.setState({ cwd: "proj", tab: "files", query: "old" });
  useUiStore.setState({ settingsOpen: true, settingsScope: "proj" });
  const createNewSession = vi.fn(async () => "created");
  useRuntimeStore.setState({ createNewSession });
  const onClose = vi.fn();
  const router = createMemoryRouter(
    [{ path: "*", element: <SkillChatDialog open cwd="proj" workspaces={[]} onClose={onClose} /> }],
    { initialEntries: ["/workspace/proj/research"] },
  );
  render(<RouterProvider router={router} />);
  expect(screen.getByLabelText("Installation scope")).toHaveValue("user");
  fireEvent.change(screen.getByLabelText("Installation scope"), { target: { value: "project" } });
  fireEvent.click(screen.getByRole("button", { name: "Open new conversation" }));
  expect(router.state.location.pathname).toBe("/workspace/proj/new");
  expect(router.state.location.state).toEqual({
    initialDraft: expect.stringContaining("Project · selected workspace installation scope"),
  });
  expect(router.state.location.state.initialDraft).toContain("Settings → Skills");
  expect(useWorkspaceSidebar.getState()).toMatchObject({ tab: "sessions", query: "old" });
  expect(useUiStore.getState().settingsOpen).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(createNewSession).not.toHaveBeenCalled();
});

it("defaults to User and offers a workspace when creating a Project skill from global Settings", async () => {
  await i18n.changeLanguage("en");
  const create = vi.spyOn(skillsMutations, "create").mockResolvedValue({ ok: true });
  const onSaved = vi.fn();
  render(<SkillEditorDialog open cwd="" workspaces={["/first", "/second"]} onClose={() => {}} onSaved={onSaved} />);
  expect(screen.getByLabelText("Installation scope")).toHaveValue("user");
  fireEvent.change(screen.getByLabelText("Installation scope"), { target: { value: "project" } });
  fireEvent.change(screen.getByLabelText("Workspace"), { target: { value: "/second" } });
  fireEvent.change(screen.getByLabelText(i18n.t("skills.formName")), { target: { value: "review" } });
  fireEvent.change(screen.getByLabelText(i18n.t("skills.formDescription")), { target: { value: "Review a report" } });
  fireEvent.click(screen.getByRole("button", { name: i18n.t("common.save") }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(false));
  expect(create).toHaveBeenCalledWith("/second", { name: "review", description: "Review a report", body: "" }, "project");
});
