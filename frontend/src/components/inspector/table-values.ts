// Table cell value semantics shared by preview sorting and numeric alignment.
// Numeric cells are compared as decimal digit strings so values beyond
// Number.MAX_SAFE_INTEGER keep their ordering and exponents never overflow.

const NUMERIC_VALUE_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NUMERIC_VALUE_PARTS_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const POSITIVE_INFINITY_TOKENS = new Set(["inf", "+inf", "infinity", "+infinity"]);
const NEGATIVE_INFINITY_TOKENS = new Set(["-inf", "-infinity"]);
/** Supported exponent range. Real scientific tables stay well inside three
 *  digits; this bound keeps the scale arithmetic exact while still accepting
 *  values like 1e309 that Number would turn into Infinity. */
export const TABLE_NUMERIC_MAX_EXPONENT = 9999;
// Explicit missing-value contract: empty, "-" and NaN/NA spellings are absent.
// ±Infinity is a numeric extreme, not a missing value.
export const MISSING_TABLE_CELL_VALUES = ["", "-", "na", "n/a", "nan"] as const;

const MISSING_VALUE_TOKENS = new Set<string>(MISSING_TABLE_CELL_VALUES);

interface ParsedDecimal {
  // 0 for zero, otherwise the sign of the value.
  sign: -1 | 0 | 1;
  // Significant digits without leading zeros; the integer part of the significand.
  digits: string;
  // value = sign * digits * 10^scale
  scale: number;
}

export function isMissingTableCellValue(value: string | undefined): boolean {
  return MISSING_VALUE_TOKENS.has((value ?? "").trim().toLowerCase());
}

export function parseNumericTableCellValue(
  value: string | undefined,
): ParsedDecimal | { infinite: -1 | 1 } | null {
  const trimmed = (value ?? "").trim();
  const lower = trimmed.toLowerCase();
  if (POSITIVE_INFINITY_TOKENS.has(lower)) return { infinite: 1 };
  if (NEGATIVE_INFINITY_TOKENS.has(lower)) return { infinite: -1 };
  if (!NUMERIC_VALUE_RE.test(trimmed)) return null;
  const parts = NUMERIC_VALUE_PARTS_RE.exec(trimmed);
  if (!parts) return null;
  const [, signPart, intPart = "", fracPart = "", expPart] = parts;
  const digits = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (digits.length === 0) return { sign: 0, digits: "0", scale: 0 };
  const exponent = expPart ? Number.parseInt(expPart, 10) : 0;
  if (!Number.isFinite(exponent) || Math.abs(exponent) > TABLE_NUMERIC_MAX_EXPONENT) return null;
  return { sign: signPart === "-" ? -1 : 1, digits, scale: exponent - fracPart.length };
}

function compareMagnitudes(a: ParsedDecimal, b: ParsedDecimal): number {
  const aOrder = a.digits.length + a.scale;
  const bOrder = b.digits.length + b.scale;
  if (aOrder !== bOrder) return aOrder < bOrder ? -1 : 1;
  const length = Math.max(a.digits.length, b.digits.length);
  for (let index = 0; index < length; index += 1) {
    const digitA = index < a.digits.length ? a.digits.charCodeAt(index) : 48;
    const digitB = index < b.digits.length ? b.digits.charCodeAt(index) : 48;
    if (digitA !== digitB) return digitA < digitB ? -1 : 1;
  }
  return 0;
}

function isInfiniteValue(value: ParsedDecimal | { infinite: -1 | 1 }): value is { infinite: -1 | 1 } {
  return "infinite" in value;
}

function compareParsedDecimals(a: ParsedDecimal, b: ParsedDecimal): number {
  if (a.sign !== b.sign) return a.sign < b.sign ? -1 : 1;
  if (a.sign === 0) return 0;
  return a.sign * compareMagnitudes(a, b);
}

// Ascending order. -Infinity < finite numbers < +Infinity. Missing or NaN
// values (empty, "-", NA, N/A, NaN) always sort after every number.
export function compareNumericTableCellValues(a: string | undefined, b: string | undefined): number {
  const parsedA = parseNumericTableCellValue(a);
  const parsedB = parseNumericTableCellValue(b);
  if (!parsedA && !parsedB) return 0;
  if (!parsedA) return 1;
  if (!parsedB) return -1;
  if (isInfiniteValue(parsedA) && isInfiniteValue(parsedB)) return parsedA.infinite - parsedB.infinite;
  if (isInfiniteValue(parsedA)) return parsedA.infinite;
  if (isInfiniteValue(parsedB)) return -parsedB.infinite;
  return compareParsedDecimals(parsedA, parsedB);
}

export function isNumericTableColumn(values: Array<string | undefined>): boolean {
  let hasNumeric = false;
  for (const value of values) {
    if (isMissingTableCellValue(value)) continue;
    if (!parseNumericTableCellValue(value)) return false;
    hasNumeric = true;
  }
  return hasNumeric;
}
