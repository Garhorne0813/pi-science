/** Workbench residue quotes store a JSON payload in `quote.text` so the model
 *  receives the exact pinned inputs and provenance instructions. The transcript
 *  and composer render this parsed summary instead of the raw JSON. */

export interface WorkbenchQuoteSummaryData {
  workbenchId: string;
  revision: number;
  panelId: string;
  sourcePath: string;
  sourceSha256?: string;
  referencePosition?: number;
  residueName?: string;
  chain: string;
  authSeq: number;
  insCode: string;
  anchorSha256?: string;
  inputCount: number;
  raw: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseWorkbenchQuote(text: string): WorkbenchQuoteSummaryData | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.residue) || !isRecord(parsed.source)) return null;
  const { workbenchId, revision, panelId, referencePosition, anchorSha256, inputs, residue, source } = parsed;
  const { chain, authSeq, insCode, residueName } = residue;
  const { path, sha256 } = source;
  if (
    typeof workbenchId !== "string" ||
    typeof revision !== "number" ||
    !Number.isFinite(revision) ||
    typeof panelId !== "string" ||
    typeof chain !== "string" ||
    typeof authSeq !== "number" ||
    typeof path !== "string"
  ) {
    return null;
  }
  return {
    workbenchId,
    revision,
    panelId,
    sourcePath: path,
    sourceSha256: typeof sha256 === "string" ? sha256 : undefined,
    referencePosition: typeof referencePosition === "number" ? referencePosition : undefined,
    residueName: typeof residueName === "string" && residueName ? residueName : undefined,
    chain,
    authSeq,
    insCode: typeof insCode === "string" ? insCode : "",
    anchorSha256: typeof anchorSha256 === "string" ? anchorSha256 : undefined,
    inputCount: Array.isArray(inputs) && inputs.length ? inputs.length : 1,
    raw: text,
  };
}
