import { describe, expect, it } from "vitest";
import {
  MISSING_TABLE_CELL_VALUES,
  compareNumericTableCellValues,
  isMissingTableCellValue,
  isNumericTableColumn,
  parseNumericTableCellValue,
} from "./table-values";

const sortByString = (values: string[]) =>
  [...values].sort((a, b) => compareNumericTableCellValues(a, b));

describe("table cell missing values", () => {
  it("recognizes empty, dash and NaN spellings but not numeric infinities", () => {
    for (const value of ["", " ", "-", " NA ", " n/a ", "NaN", undefined]) {
      expect(isMissingTableCellValue(value)).toBe(true);
    }
    for (const value of ["0", "1e3", "-2.5", "INF", "-inf", "Infinity", "infinityx", "NAme"]) {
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
    expect(parseNumericTableCellValue("Inf")).toEqual({ infinite: 1 });
    expect(parseNumericTableCellValue("-Infinity")).toEqual({ infinite: -1 });
    expect(parseNumericTableCellValue("NaN")).toBeNull();
    expect(parseNumericTableCellValue("NA")).toBeNull();
    expect(parseNumericTableCellValue("1.2.3")).toBeNull();
    expect(parseNumericTableCellValue("1e10000")).toBeNull();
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

  it("orders signed infinities around the finite range and keeps NaN last", () => {
    expect(sortByString(["Inf", "1e309", "-Infinity", "-2", "NaN"])).toEqual([
      "-Infinity",
      "-2",
      "1e309",
      "Inf",
      "NaN",
    ]);
    expect(compareNumericTableCellValues("-inf", "-Infinity")).toBe(0);
    expect(compareNumericTableCellValues("-inf", "1")).toBeLessThan(0);
    expect(compareNumericTableCellValues("Inf", "-1e308")).toBeGreaterThan(0);
    expect(compareNumericTableCellValues("Inf", "-Inf")).toBeGreaterThan(0);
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
    expect(isNumericTableColumn(["1", "Inf", "-Infinity", "NaN"])).toBe(true);
  });

  it("rejects columns with non-numeric content and columns without numbers", () => {
    expect(isNumericTableColumn(["1", "2", "abc"])).toBe(false);
    expect(isNumericTableColumn(["1", "1e10000"])).toBe(false);
    expect(isNumericTableColumn(["NA", ""])).toBe(false);
    expect(isNumericTableColumn([])).toBe(false);
  });
});

// Deterministic PRNG so a failure is reproducible from the seed in the output.
function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randomInt = (random: () => number, max: number) => Math.floor(random() * max);
const randomDigits = (random: () => number, length: number) => {
  let digits = "";
  for (let index = 0; index < length; index += 1) digits += String(randomInt(random, 10));
  return digits;
};

/** Independent reference: exact value as sign * mantissa * 10^exponent (BigInt only). */
function referenceParse(raw: string) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!match) return null;
  const [, signPart = "", intPart = "", fracPart = "", expPart = "0"] = match;
  const rawDigits = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (!rawDigits) return { sign: 0, mantissa: 0n, exponent: 0 };
  return {
    sign: signPart === "-" ? -1 : 1,
    mantissa: BigInt(rawDigits),
    exponent: Number.parseInt(expPart, 10) - fracPart.length,
  };
}

/** Compare two exact decimals by scaling both mantissas to the smaller exponent. */
function referenceCompare(leftRaw: string, rightRaw: string) {
  const left = referenceParse(leftRaw)!;
  const right = referenceParse(rightRaw)!;
  const exponent = Math.min(left.exponent, right.exponent);
  const leftScaled = left.mantissa * 10n ** BigInt(left.exponent - exponent);
  const rightScaled = right.mantissa * 10n ** BigInt(right.exponent - exponent);
  const l = left.sign < 0 ? -leftScaled : leftScaled;
  const r = right.sign < 0 ? -rightScaled : rightScaled;
  return l < r ? -1 : l > r ? 1 : 0;
}

describe("TB-01 differential evidence", () => {
  it("matches BigInt ordering on 750 random integers, including unsafe magnitudes and signed forms", () => {
    const random = mulberry32(0x29101);
    for (let index = 0; index < 750; index += 1) {
      const length = 1 + randomInt(random, 80);
      const digits = randomDigits(random, length).replace(/^0+/, "") || "0";
      const withZeros = random() < 0.25 ? `${"0".repeat(randomInt(random, 4))}${digits}` : digits;
      const sign = random() < 0.5 ? "" : random() < 0.5 ? "-" : "+";
      const a = `${sign}${withZeros}`;
      const b = `${random() < 0.5 ? "" : "-"}${randomDigits(random, 1 + randomInt(random, 80)).replace(/^0+/, "") || "0"}`;
      const expected = BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
      expect(compareNumericTableCellValues(a, b), `${a} vs ${b}`).toBe(expected);
    }
  });

  it("matches an exact reference implementation on 750 random decimals and exponents", () => {
    const random = mulberry32(0x29102);
    const makeValue = () => {
      const intDigits = randomDigits(random, 1 + randomInt(random, 6)).replace(/^0+/, "") || "0";
      const fracDigits = randomDigits(random, 1 + randomInt(random, 5));
      const sign = random() < 0.4 ? (random() < 0.5 ? "-" : "+") : "";
      const mantissa =
        random() < 0.15
          ? `.${fracDigits}`
          : random() < 0.2
            ? `${intDigits}.`
            : `${intDigits}.${fracDigits}`;
      const exponent =
        random() < 0.5 ? "" : `e${["", "+", "-"][randomInt(random, 3)]}${randomInt(random, 340)}`;
      return `${sign}${mantissa}${exponent}`;
    };
    for (let index = 0; index < 750; index += 1) {
      const a = makeValue();
      const b = makeValue();
      expect(compareNumericTableCellValues(a, b), `${a} vs ${b}`).toBe(referenceCompare(a, b));
    }
  });

  it("treats the documented missing set as missing and sorts it last in both directions", () => {
    for (const token of MISSING_TABLE_CELL_VALUES) {
      expect(isMissingTableCellValue(token)).toBe(true);
      expect(isMissingTableCellValue(` ${token} `)).toBe(true);
      expect(isNumericTableColumn(["1", token, "2.5"])).toBe(true);
    }
    expect(isNumericTableColumn(["-", "1"])).toBe(true);
    expect(isMissingTableCellValue("-0")).toBe(false);
    expect(isMissingTableCellValue("+5")).toBe(false);
    expect(compareNumericTableCellValues("-", "NA")).toBe(0);
    expect(compareNumericTableCellValues("-", "-2")).toBe(1);
  });
});
