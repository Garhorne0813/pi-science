export type ChainResidue = {
  name: string;
  labelSeqId?: number;
  authSeq: number;
  insCode: string;
};

export type MappedChainSequence = {
  chain: string;
  residues: ChainResidue[];
};

export type HomomerResult = {
  homomer: boolean;
  reason?: "multiNeedsCopies" | "notHomomer";
};

function ordered(residues: ChainResidue[]) {
  return [...residues].sort((a, b) => {
    const la = a.labelSeqId ?? a.authSeq;
    const lb = b.labelSeqId ?? b.authSeq;
    if (la !== lb) return la - lb;
    if (a.insCode !== b.insCode) return a.insCode < b.insCode ? -1 : 1;
    return 0;
  });
}

function matchesTerminalOverhang(a: string[], b: string[]) {
  for (let offset = -(b.length - 2); offset <= a.length - 2; offset++) {
    let overlap = 0;
    let ok = true;
    for (let i = 0; i < a.length; i++) {
      const j = i - offset;
      if (j < 0 || j >= b.length) continue;
      overlap++;
      if (a[i] !== b[j]) {
        ok = false;
        break;
      }
    }
    if (ok && overlap >= Math.max(2, Math.min(a.length, b.length) - 2)) return true;
  }
  return false;
}

/** Compare observed polymer sequences, ignoring unresolved terminal residues only. */
export function samePolymerSequence(a: ChainResidue[], b: ChainResidue[]): boolean {
  const ra = ordered(a);
  const rb = ordered(b);
  if (!ra.length || !rb.length) return false;
  const labelsA = ra.every((r) => Number.isFinite(r.labelSeqId));
  const labelsB = rb.every((r) => Number.isFinite(r.labelSeqId));
  if (labelsA && labelsB) {
    const ma = new Map(ra.map((r) => [r.labelSeqId!, r.name]));
    const mb = new Map(rb.map((r) => [r.labelSeqId!, r.name]));
    const shared = [...ma.keys()].filter((k) => mb.has(k)).sort((x, y) => x - y);
    if (shared.length < 2) return false;
    for (const k of shared) if (ma.get(k) !== mb.get(k)) return false;
    const min = shared[0]!;
    const max = shared[shared.length - 1]!;
    for (const k of ma.keys()) if (!mb.has(k) && k > min && k < max) return false;
    for (const k of mb.keys()) if (!ma.has(k) && k > min && k < max) return false;
    return true;
  }
  return matchesTerminalOverhang(
    ra.map((r) => r.name),
    rb.map((r) => r.name),
  );
}

/** Multi-chain linkage is available only when all mapped chains are equivalent. */
export function detectHomomer(sequences: MappedChainSequence[]): HomomerResult {
  const orderedChains = [...sequences]
    .filter((item) => item.residues.length > 0)
    .sort((a, b) => (a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : 0));
  if (orderedChains.length < 2) return { homomer: false, reason: "multiNeedsCopies" };
  const first = orderedChains[0]!;
  for (const other of orderedChains.slice(1)) {
    if (!samePolymerSequence(first.residues, other.residues))
      return { homomer: false, reason: "notHomomer" };
  }
  return { homomer: true };
}
