import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it("treats NA/NaN cells as missing values without degrading the numeric column", () => {
    render(
      <AstryxTestWrapper>
        <TablePreview
          table={{
            columns: ["sample", "value"],
            rows: [
              ["A", "NA"],
              ["B", "2"],
              ["C", "1e-325"],
              ["D", "10"],
            ],
            truncated: false,
          }}
        />
      </AstryxTestWrapper>,
    );

    expect(screen.getByRole("columnheader", { name: "value" })).toHaveClass("text-right");
    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "C", "1e-325",
      "B", "2",
      "D", "10",
      "A", "NA",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "D", "10",
      "B", "2",
      "C", "1e-325",
      "A", "NA",
    ]);
  });

  it("keeps exact order for large integers and exponents beyond Number range", () => {
    render(
      <AstryxTestWrapper>
        <TablePreview
          table={{
            columns: ["sample", "value"],
            rows: [
              ["A", "9007199254740993"],
              ["B", "9007199254740992"],
              ["C", "1e309"],
              ["D", "1e308"],
            ],
            truncated: false,
          }}
        />
      </AstryxTestWrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "B", "9007199254740992",
      "A", "9007199254740993",
      "D", "1e308",
      "C", "1e309",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "C", "1e309",
      "D", "1e308",
      "A", "9007199254740993",
      "B", "9007199254740992",
    ]);
  });

  it("renders empty text cells last in both sort directions", () => {
    render(
      <AstryxTestWrapper>
        <TablePreview
          table={{
            columns: ["sample", "note"],
            rows: [
              ["A", ""],
              ["B", "zebra"],
              ["C", "alpha"],
            ],
            truncated: false,
          }}
        />
      </AstryxTestWrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: "note" }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "C", "alpha",
      "B", "zebra",
      "A", "",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "note" }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "B", "zebra",
      "C", "alpha",
      "A", "",
    ]);
  });

  it("keeps every documented missing token at the end in both sort directions", () => {
    const rows = [
      ["N1", "-"],
      ["B", "2"],
      ["N2", "NA"],
      ["A", "-2"],
      ["N3", "N/A"],
      ["C", "1e-325"],
      ["N4", "NaN"],
      ["D", "1e309"],
    ];
    render(
      <AstryxTestWrapper>
        <TablePreview table={{ columns: ["sample", "value"], rows, truncated: false }} />
      </AstryxTestWrapper>,
    );

    expect(screen.getByRole("columnheader", { name: "value" })).toHaveClass("text-right");
    // A lone "-" is a missing value, not a text cell: the column stays numeric.
    expect(screen.getByRole("cell", { name: "-" })).toHaveClass("text-right", "font-mono");
    const samplesInOrder = () =>
      screen.getAllByRole("cell").filter((_, index) => index % 2 === 0).map((cell) => cell.textContent);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(samplesInOrder()).toEqual(["A", "C", "B", "D", "N1", "N2", "N3", "N4"]);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(samplesInOrder()).toEqual(["D", "B", "C", "A", "N1", "N2", "N3", "N4"]);
  });

  it("sorts signed infinities as numeric extremes instead of missing cells", () => {
    const rows = [
      ["NEG", "-Infinity"],
      ["B", "2"],
      ["NAN", "NaN"],
      ["A", "-2"],
      ["POS", "Inf"],
    ];
    render(
      <AstryxTestWrapper>
        <TablePreview table={{ columns: ["sample", "value"], rows, truncated: false }} />
      </AstryxTestWrapper>,
    );

    expect(screen.getByRole("columnheader", { name: "value" })).toHaveClass("text-right");
    const samplesInOrder = () =>
      screen.getAllByRole("cell").filter((_, index) => index % 2 === 0).map((cell) => cell.textContent);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(samplesInOrder()).toEqual(["NEG", "A", "B", "POS", "NAN"]);

    fireEvent.click(screen.getByRole("button", { name: "value" }));
    expect(samplesInOrder()).toEqual(["POS", "B", "A", "NEG", "NAN"]);
  });

  it("admits row and column windowing without dev warnings on large and wide tables", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const columns = Array.from({ length: 24 }, (_, c) => `col_${c}`);
      const rows = Array.from({ length: 200 }, (_, r) =>
        Array.from({ length: 24 }, (_, c) => (c === 0 ? `ROW_${r}` : `${r}.${c}`)),
      );
      const { container } = render(
        <AstryxTestWrapper>
          <TablePreview table={{ columns, rows, truncated: false }} />
        </AstryxTestWrapper>,
      );

      const windowWarnings = warnSpy.mock.calls.filter((call) =>
        String(call[0] ?? "").includes("Windowing disabled"),
      );
      expect(windowWarnings).toEqual([]);

      const dataRows = Array.from(container.querySelectorAll("tbody tr")).filter(
        (tr) => tr.getAttribute("aria-hidden") !== "true" && tr.querySelectorAll("td").length > 1,
      );
      expect(dataRows.length).toBeGreaterThan(0);
      expect(dataRows.length).toBeLessThan(60);
      expect(dataRows[0]!.querySelectorAll("td").length).toBeLessThan(24);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("handles empty, single-row, and Unicode tables cleanly", () => {
    const { rerender } = render(
      <AstryxTestWrapper>
        <TablePreview table={{ columns: ["样本", "数值"], rows: [], truncated: false }} />
      </AstryxTestWrapper>,
    );
    expect(screen.getByRole("columnheader", { name: "样本" })).toBeInTheDocument();

    rerender(
      <AstryxTestWrapper>
        <TablePreview table={{ columns: ["样本", "数值"], rows: [["α-螺旋", "1.25e-8"]], truncated: false }} />
      </AstryxTestWrapper>,
    );
    expect(screen.getByRole("cell", { name: "α-螺旋" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "1.25e-8" })).toHaveClass("text-right", "font-mono");
  });
});
