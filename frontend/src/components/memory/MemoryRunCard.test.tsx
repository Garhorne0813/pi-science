import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRunCard } from "./MemoryRunCard";
import i18n from "../../i18n";

beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

it("offers review and explicit low-risk application for organization suggestions", () => {
  const actions = { apply: vi.fn(), review: vi.fn(), stop: vi.fn(), retry: vi.fn() };
  render(<MemoryRunCard run={{ id: "1", kind: "dream", status: "completed", createdAt: 1000, results: [{}] }} busy={false} {...actions} />);
  expect(screen.getByText("Organize memories")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "View suggestions" }));
  fireEvent.click(screen.getByRole("button", { name: "Apply low-risk changes" }));
  expect(actions.review).toHaveBeenCalledOnce();
  expect(actions.apply).toHaveBeenCalledOnce();
});
it("identifies Science Review and does not offer bulk application for findings", () => {
  const actions = { apply: vi.fn(), review: vi.fn(), stop: vi.fn(), retry: vi.fn() };
  render(<MemoryRunCard run={{ id: "2", kind: "science_review", status: "completed", createdAt: 1000, results: [{}] }} busy={false} {...actions} />);
  expect(screen.getByText("Science review")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Apply low-risk changes" })).toBeNull();
});

it.each(["dream", "science_review"] as const)("shows Retry only when a failed %s run can be replayed", (kind) => {
  const actions = { apply: vi.fn(), review: vi.fn(), stop: vi.fn(), retry: vi.fn() };
  const run = { id: "3", kind, status: "failed", createdAt: 1000, retryable: false };
  const { rerender } = render(<MemoryRunCard run={run} busy={false} {...actions} />);
  expect(screen.getByText("Failed")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  rerender(<MemoryRunCard run={{ ...run, retryable: true }} busy={false} {...actions} />);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(actions.retry).toHaveBeenCalledOnce();
});
