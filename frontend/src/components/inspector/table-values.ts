// Table cell value semantics shared by preview sorting and numeric alignment.
// Numeric cells are compared as decimal digit strings so values beyond
// Number.MAX_SAFE_INTEGER keep their ordering and exponents never overflow.

const NUMERIC_VALUE_PARTS_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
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

export interface ParsedDecimal {
  // 0 for zero, otherwise the sign of the value.
  sign: -1 | 0 | 1;
  // Significant digits without leading zeros; the integer part of the significand.
  digits: string;
  // value = sign * digits * 10^scale
  scale: number;
}

export type ParsedNumericTableCellValue = ParsedDecimal | { infinite: -1 | 1 } | null;

export function isMissingTableCellValue(value: string | undefined): boolean {
  return MISSING_VALUE_TOKENS.has((value ?? "").trim().toLowerCase());
}

export function parseNumericTableCellValue(
  value: string | undefined,
): ParsedNumericTableCellValue {
  const trimmed = (value ?? "").trim();
  if (trimmed.length === 0) return null;
  const firstCode = trimmed.charCodeAt(0);
  // Check infinity tokens only when the leading characters can match inf/±inf.
  if (
    firstCode === 105 ||
    firstCode === 73 ||
    (trimmed.length >= 4 &&
      (firstCode === 43 || firstCode === 45) &&
      (trimmed.charCodeAt(1) === 105 || trimmed.charCodeAt(1) === 73))
  ) {
    const lower = trimmed.toLowerCase();
    if (POSITIVE_INFINITY_TOKENS.has(lower)) return { infinite: 1 };
    if (NEGATIVE_INFINITY_TOKENS.has(lower)) return { infinite: -1 };
  }
  const parts = NUMERIC_VALUE_PARTS_RE.exec(trimmed);
  if (!parts) return null;
  const signPart = parts[1];
  const intPart = parts[2] ?? "";
  const fracPart = parts[3] ?? parts[4] ?? "";
  const expPart = parts[5];
  const combined = `${intPart}${fracPart}`;
  let firstNonZero = 0;
  while (firstNonZero < combined.length && combined.charCodeAt(firstNonZero) === 48) {
    firstNonZero += 1;
  }
  if (firstNonZero === combined.length) return { sign: 0, digits: "0", scale: 0 };
  const digits = firstNonZero === 0 ? combined : combined.slice(firstNonZero);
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
  const magnitude = compareMagnitudes(a, b);
  return magnitude === 0 ? 0 : a.sign * magnitude;
}

/** Exact arbitrary-precision comparison over pre-parsed cell values (O(L) in
 *  significand digit length). Enables Schwartzian pre-parsing without losing
 *  decimal precision. */
export function compareParsedNumericTableCellValues(
  parsedA: ParsedNumericTableCellValue,
  parsedB: ParsedNumericTableCellValue,
): number {
  if (!parsedA && !parsedB) return 0;
  if (!parsedA) return 1;
  if (!parsedB) return -1;
  if (isInfiniteValue(parsedA) && isInfiniteValue(parsedB)) return parsedA.infinite - parsedB.infinite;
  if (isInfiniteValue(parsedA)) return parsedA.infinite;
  if (isInfiniteValue(parsedB)) return -parsedB.infinite;
  return compareParsedDecimals(parsedA, parsedB);
}

// Ascending order. -Infinity < finite numbers < +Infinity. Missing or NaN
// values (empty, "-", NA, N/A, NaN) always sort after every number.
export function compareNumericTableCellValues(a: string | undefined, b: string | undefined): number {
  return compareParsedNumericTableCellValues(
    parseNumericTableCellValue(a),
    parseNumericTableCellValue(b),
  );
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
