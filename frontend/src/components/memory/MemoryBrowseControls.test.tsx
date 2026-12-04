import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryBrowseControls } from "./MemoryBrowseControls";
import i18n from "../../i18n";

beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

it("shows the review count and exposes Archive only when selected from the menu", () => {
  const onChange = vi.fn();
  const { rerender } = render(<MemoryBrowseControls filter="all" pending={3} onChange={onChange} />);
  expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("button", { name: "Archived" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Pending review (3)" }));
  expect(onChange).toHaveBeenCalledWith("pending");
  rerender(<MemoryBrowseControls filter="archived" pending={3} onChange={onChange} />);
  expect(screen.getByRole("button", { name: "Archived" })).toHaveAttribute("aria-pressed", "true");
});
