import { describe, expect, it } from "vitest";
import {
  compareNumericTableCellValues,
  isMissingTableCellValue,
  isNumericTableColumn,
  parseNumericTableCellValue,
} from "./table-values";

const sortByString = (values: string[]) =>
  [...values].sort((a, b) => compareNumericTableCellValues(a, b));

describe("table cell missing values", () => {
  it("recognizes empty, NA and non-finite tokens regardless of case and padding", () => {
    for (const value of ["", " ", "NA", " n/a ", "NaN", "INF", "-inf", "Infinity", undefined]) {
      expect(isMissingTableCellValue(value)).toBe(true);
    }
    for (const value of ["0", "1e3", "-2.5", "infinityx", "NAme"]) {
      expect(isMissingTableCellValue(value)).toBe(false);
    }
  });
});

describe("parseNumericTableCellValue", () => {
  it("parses plain, leading-dot, signed and exponential forms", () => {
    expect(parseNumericTableCellValue("1.20")).toMatchObject({ sign: 1, digits: "120", scale: -2 });
    expect(parseNumericTableCellValue(".5")).toMatchObject({ sign: 1, digits: "5", scale: -1 });
    expect(parseNumericTableCellValue("-2.5")).toMatchObject({ sign: -1, digits: "25", scale: -1 });
    expect(parseNumericTableCellValue("1e3")).toMatchObject({ sign: 1, digits: "1", scale: 3 });
    expect(parseNumericTableCellValue("1e-325")).toMatchObject({ sign: 1, digits: "1", scale: -325 });
    expect(parseNumericTableCellValue("0.0")).toEqual({ sign: 0, digits: "0", scale: 0 });
    expect(parseNumericTableCellValue("NA")).toBeNull();
    expect(parseNumericTableCellValue("1.2.3")).toBeNull();
  });
});

describe("compareNumericTableCellValues", () => {
  it("orders plain decimals and integers without Number conversion", () => {
    expect(compareNumericTableCellValues("-2.5", "10")).toBeLessThan(0);
    expect(compareNumericTableCellValues("0", "-1e-325")).toBeGreaterThan(0);
    expect(compareNumericTableCellValues("1.2", "1.20")).toBe(0);
  });

  it("keeps exact ordering beyond Number.MAX_SAFE_INTEGER", () => {
    expect(sortByString(["9007199254740993", "9007199254740992"])).toEqual([
      "9007199254740992",
      "9007199254740993",
    ]);
  });

  it("orders tiny and huge exponents that Number turns into 0 or Infinity", () => {
    expect(sortByString(["1e-325", "0", "-1e-325"])).toEqual(["-1e-325", "0", "1e-325"]);
    expect(sortByString(["1e309", "1e308"])).toEqual(["1e308", "1e309"]);
  });

  it("sorts missing and non-numeric values last in ascending order", () => {
    expect(sortByString(["NA", "2", "", "-1"])).toEqual(["-1", "2", "NA", ""]);
    expect(compareNumericTableCellValues("NA", "2")).toBe(1);
    expect(compareNumericTableCellValues("2", "NA")).toBe(-1);
    expect(compareNumericTableCellValues("NA", "NaN")).toBe(0);
  });
});

describe("isNumericTableColumn", () => {
  it("treats missing tokens as absent values instead of degrading the column", () => {
    expect(isNumericTableColumn(["1", "NA", "2.5e-3", ""])).toBe(true);
  });

  it("rejects columns with non-numeric content and columns without numbers", () => {
    expect(isNumericTableColumn(["1", "2", "abc"])).toBe(false);
    expect(isNumericTableColumn(["NA", ""])).toBe(false);
    expect(isNumericTableColumn([])).toBe(false);
  });
});
