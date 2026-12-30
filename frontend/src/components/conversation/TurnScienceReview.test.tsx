import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import "../../i18n";
import { apiRequest } from "../../lib/client/api";
import { TurnScienceReview } from "./TurnScienceReview";

vi.mock("../../lib/client/api", () => ({ apiRequest: vi.fn() }));

it("loads review findings only when opened and starts a review for this turn", async () => {
  vi.mocked(apiRequest)
    .mockResolvedValueOnce({ review: null })
    .mockResolvedValueOnce({
      id: "review",
      status: "completed",
      executionIds: ["exec-1"],
      findings: [{ id: "finding", title: "Compare the recorded totals", body: "The report says 40. The run returned 32." }],
    });
  const view = render(<TurnScienceReview cwd="/work" sessionId="session" turnId="older-turn" />);
  expect(apiRequest).not.toHaveBeenCalled();
  const details = view.container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));

  fireEvent.click(await screen.findByRole("button", { name: "Review this report" }));
  expect(await screen.findByText("The report says 40. The run returned 32.")).toBeInTheDocument();
  expect(apiRequest).toHaveBeenLastCalledWith("/api/project-knowledge/science-review", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ cwd: "/work", session_id: "session", turn_id: "older-turn", trigger: "manual" }),
  }));
  expect(view.container.querySelector('a[href$="execution=exec-1"]')).not.toBeNull();
});
