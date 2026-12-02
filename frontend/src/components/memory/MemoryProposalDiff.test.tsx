import { afterEach, beforeAll, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { contentSchema } from "@pi-science/contracts";
import { changedMemoryFields, MemoryProposalDiff } from "./MemoryProposalDiff";
import i18n from "../../i18n";

beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

it("shows the complete before and after without exposing unchanged fields", () => {
  const current = contentSchema.parse({ scope: "project", kind: "finding", title: "Result", body: "The value is 12 units." });
  const candidate = { ...current, body: "The value is 14 units.", pinned: true };
  expect(changedMemoryFields(current, candidate)).toEqual(["body", "pinned"]);
  const { container } = render(<MemoryProposalDiff current={current} candidate={candidate} />);
  expect(screen.getByText("Current version")).toBeVisible();
  expect(screen.getByText("Proposed version")).toBeVisible();
  expect(container.querySelector("del")).toHaveTextContent("12");
  expect(container.querySelector("ins")).toHaveTextContent("14");
  expect(screen.getByText("Pinned")).toBeVisible();
  expect(screen.queryByText("Result")).toBeNull();
});
