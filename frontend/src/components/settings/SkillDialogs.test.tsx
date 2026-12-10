import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { SkillChatDialog, SkillEditorDialog } from "./SkillDialogs";
import { FeedbackProvider } from "../feedback/FeedbackProvider";
import { useUiStore } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { skillsMutations } from "../../lib/skills/skills-mutations";
import i18n from "../../i18n";

afterEach(() => {
  cleanup();
  useUiStore.getState().closeSettings();
  vi.restoreAllMocks();
});

it("carries the selected skill scope into the assistant's draft on the shared conversation landing", async () => {
  await i18n.changeLanguage("en");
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
  expect(router.state.location.state.initialDraft).toContain("Research tools → Skills");
  expect(useUiStore.getState().settingsOpen).toBe(false);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(createNewSession).not.toHaveBeenCalled();
});

it("defaults to User and offers a workspace when creating a Project skill from the global tools scope", async () => {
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

it("confirms before closing an edited skill", async () => {
  await i18n.changeLanguage("en");
  const onClose = vi.fn();
  render(
    <FeedbackProvider>
      <SkillEditorDialog open cwd="" workspaces={[]} onClose={onClose} onSaved={() => undefined} />
    </FeedbackProvider>,
  );
  fireEvent.change(screen.getByLabelText(i18n.t("skills.formName")), { target: { value: "review" } });
  fireEvent.change(screen.getByLabelText(i18n.t("skills.formDescription")), { target: { value: "Review a report" } });
  fireEvent.click(screen.getByRole("button", { name: i18n.t("common.cancel") }));

  const confirm = await screen.findByRole("alertdialog");
  expect(confirm).toHaveTextContent("Discard unsaved skill changes?");
  fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: i18n.t("common.cancel") }));
  const second = await screen.findByRole("alertdialog");
  fireEvent.click(within(second).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});
