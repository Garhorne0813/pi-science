import { describe, expect, it } from "vitest";
import { parseWorkbenchQuote } from "./workbench-quote";

const payload = {
  workbenchId: "board-1",
  revision: 3,
  panelId: "panel-1",
  source: { path: "structures/sample.pdb", sha256: "abcdef0123456789", binding: "snapshot" },
  mapping: { path: "mapping.json" },
  referencePosition: 17,
  inputs: [{ panelId: "panel-1", source: { path: "structures/sample.pdb" } }, { panelId: "panel-2" }],
  anchorSha256: "1234567890abcdef",
  residue: { chain: "B", authSeq: 42, insCode: "A", residueName: "LYS", labelSeqId: 50 },
};

describe("parseWorkbenchQuote", () => {
  it("parses a pinned residue quote into summary fields and keeps the raw text", () => {
    const raw = JSON.stringify(payload, null, 2);
    expect(parseWorkbenchQuote(raw)).toEqual({
      workbenchId: "board-1",
      revision: 3,
      panelId: "panel-1",
      sourcePath: "structures/sample.pdb",
      sourceSha256: "abcdef0123456789",
      referencePosition: 17,
      residueName: "LYS",
      chain: "B",
      authSeq: 42,
      insCode: "A",
      anchorSha256: "1234567890abcdef",
      inputCount: 2,
      raw,
    });
  });

  it("applies defaults for optional insertion code, residue name, hash and inputs", () => {
    const raw = JSON.stringify({
      workbenchId: "board-1",
      revision: 1,
      panelId: "p",
      source: { path: "a.pdb" },
      residue: { chain: "A", authSeq: 7, residueName: "" },
      inputs: [],
    });
    const summary = parseWorkbenchQuote(raw)!;
    expect(summary.insCode).toBe("");
    expect(summary.residueName).toBeUndefined();
    expect(summary.referencePosition).toBeUndefined();
    expect(summary.sourceSha256).toBeUndefined();
    expect(summary.inputCount).toBe(1);
    expect(summary.raw).toBe(raw);
  });

  it("rejects plain text, malformed JSON, arrays and payloads missing required fields", () => {
    expect(parseWorkbenchQuote("plain text")).toBeNull();
    expect(parseWorkbenchQuote("")).toBeNull();
    expect(parseWorkbenchQuote("{broken")).toBeNull();
    expect(parseWorkbenchQuote("[1,2]")).toBeNull();
    expect(parseWorkbenchQuote("{}")).toBeNull();
    expect(parseWorkbenchQuote(JSON.stringify({ ...payload, source: { sha256: "x" } }))).toBeNull();
    expect(parseWorkbenchQuote(JSON.stringify({ ...payload, residue: { chain: "A", authSeq: "42" } }))).toBeNull();
    expect(parseWorkbenchQuote(JSON.stringify({ ...payload, revision: "3" }))).toBeNull();
    expect(parseWorkbenchQuote(JSON.stringify({ ...payload, workbenchId: undefined }))).toBeNull();
  });
});
