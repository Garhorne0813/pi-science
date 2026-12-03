import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TablePreview } from "./TablePreview";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import i18n from "@/i18n";

beforeEach(async () => {
  await i18n.changeLanguage("en");
});
afterEach(cleanup);

describe("TablePreview", () => {
  it("aligns numeric columns including scientific notation and visibly reports truncation", () => {
    render(
      <AstryxTestWrapper>
        <TablePreview table={{ columns: ["sample", "value"], rows: [["A", "-1.2e-3"], ["B", "0"]], truncated: true }} />
      </AstryxTestWrapper>,
    );
    expect(screen.getByRole("columnheader", { name: "value" })).toHaveClass("text-right");
    expect(screen.getByRole("cell", { name: "-1.2e-3" })).toHaveClass("text-right", "font-mono");
    expect(screen.getByRole("cell", { name: "A" })).toHaveClass("text-left");
    expect(screen.getByRole("status")).toHaveTextContent(/2/);
  });

  it("sorts numeric and text columns via header sort buttons and filters rows", () => {
    render(
      <AstryxTestWrapper>
        <TablePreview
          table={{
            columns: ["sample", "value"],
            rows: [
              ["B", "10"],
              ["A", "-2.5"],
              ["C", "2"],
            ],
            truncated: false,
          }}
        />
      </AstryxTestWrapper>,
    );

    const valueHeader = screen.getByRole("columnheader", { name: "value" });
    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(valueHeader).toHaveAttribute("aria-sort", "ascending");
    const ascCells = screen.getAllByRole("cell").map((cell) => cell.textContent);
    expect(ascCells).toEqual(["A", "-2.5", "C", "2", "B", "10"]);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(valueHeader).toHaveAttribute("aria-sort", "descending");
    const descCells = screen.getAllByRole("cell").map((cell) => cell.textContent);
    expect(descCells).toEqual(["B", "10", "C", "2", "A", "-2.5"]);

    fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), { target: { value: "A" } });
    expect(screen.getByRole("cell", { name: "A" })).toBeInTheDocument();
    expect(screen.queryByRole("cell", { name: "B" })).toBeNull();
    expect(screen.getByText("1 of 3 rows")).toBeInTheDocument();
  });
});
