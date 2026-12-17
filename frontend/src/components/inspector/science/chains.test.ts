import { describe, expect, it } from "vitest";
import { detectHomomer, samePolymerSequence, type ChainResidue } from "./chains";

const residue = (labelSeqId: number, name: string): ChainResidue => ({
  labelSeqId,
  name,
  authSeq: labelSeqId,
  insCode: "",
});

describe("homomultimer chain detection", () => {
  it("detects identical mapped chains", () => {
    const seq = ["ALA", "GLY", "SER", "THR"].map((name, i) => residue(i + 1, name));
    expect(samePolymerSequence(seq, seq)).toBe(true);
    expect(detectHomomer([{ chain: "A", residues: seq }, { chain: "B", residues: seq }])).toEqual({
      homomer: true,
    });
  });

  it("ignores unresolved terminal residues on either chain", () => {
    const full = ["ALA", "GLY", "SER", "THR", "VAL", "LEU"].map((name, i) => residue(i + 1, name));
    const nTerminalLoss = full.slice(2);
    expect(samePolymerSequence(full, nTerminalLoss)).toBe(true);
    expect(
      samePolymerSequence(full.slice(0, 5), [...full.slice(1)]),
    ).toBe(true);
    expect(
      detectHomomer([
        { chain: "A", residues: full },
        { chain: "B", residues: nTerminalLoss },
        { chain: "C", residues: full.slice(1) },
      ]),
    ).toEqual({ homomer: true });
  });

  it("rejects internal sequence gaps and different sequences", () => {
    const full = ["ALA", "GLY", "SER", "THR", "VAL", "LEU"].map((name, i) => residue(i + 1, name));
    const internalLoss = [...full.slice(0, 2), ...full.slice(3)];
    expect(samePolymerSequence(full, internalLoss)).toBe(false);
    const different = full.map((r, i) => (i === 2 ? residue(r.labelSeqId!, "PRO") : r));
    expect(samePolymerSequence(full, different)).toBe(false);
    expect(
      detectHomomer([{ chain: "A", residues: full }, { chain: "B", residues: different }]),
    ).toEqual({ homomer: false, reason: "notHomomer" });
  });

  it("requires at least two mapped chains", () => {
    const seq = ["ALA", "GLY"].map((name, i) => residue(i + 1, name));
    expect(detectHomomer([{ chain: "A", residues: seq }])).toEqual({
      homomer: false,
      reason: "multiNeedsCopies",
    });
  });

  it("falls back to terminal-overhang sequence comparison without labels", () => {
    const a = ["ALA", "GLY", "SER", "THR"].map((name, i) => ({ name, authSeq: i + 1, insCode: "" }));
    const b = ["GLY", "SER", "THR"].map((name, i) => ({ name, authSeq: i + 3, insCode: "" }));
    expect(samePolymerSequence(a, b)).toBe(true);
  });
});
