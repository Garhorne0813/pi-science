import { StructureElement, StructureProperties, Unit } from "molstar/lib/mol-model/structure";
import { OrderedSet, SortedArray } from "molstar/lib/mol-data/int";
import type { MolstarViewerHandle } from "@/lib/viewers/molstar";
import { residueMapSchema } from "@pi-science/contracts/workbench";
import { NEIGHBOR_RADIUS, type CoordinateHub, type SiteCopy } from "./hub";
import { readBytes, type Observe } from "./data";
import { trace } from "./trace";
import { detectHomomer, type ChainResidue } from "./chains";

type ResidueGroup = {
  key: string;
  chain: string;
  authSeq: number;
  insCode: string;
  labelSeqId?: number;
  name: string;
  unit: Unit;
  indices: number[];
  coords: number[];
};
type Resolved = {
  copies: { group: ResidueGroup; neighbors: { group: ResidueGroup; distance: number }[] }[];
  missing: string[];
  conflict: boolean;
};

export async function linkStructure(
  handle: MolstarViewerHandle,
  hub: CoordinateHub,
  id: string,
  url: string,
  text: string,
  signal: AbortSignal,
  observe?: Observe,
) {
  const input = await readBytes(url, signal, "mapping", observe);
  const mapping = residueMapSchema.parse(JSON.parse(new TextDecoder().decode(input)));
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (n) => n.toString(16).padStart(2, "0"),
  ).join("");
  signal.throwIfAborted();
  if (hash !== mapping.sourceSha256) {
    hub.report(id, "stale", { key: "science.reason.mappingMismatch" });
    observeLocalStructurePick(handle, hub, id, signal);
    return;
  }
  const plugin = handle.viewer.plugin;
  const structure = plugin.managers.structure.hierarchy.current.structures[0]?.cell.obj?.data;
  if (!structure) return hub.report(id, "unmapped", { key: "science.reason.molMissing" });
  const key = (chain: string, n: number, ins: string) => JSON.stringify([chain, n, ins.trim()]);
  const residueName = (k: string) => {
    try {
      const [chain, n, ins] = JSON.parse(k) as [string, number, string];
      return chain + ":" + n + (ins ?? "");
    } catch {
      return k;
    }
  };

  const refs = new Map<number, string[]>();
  const locals = new Map<string, number[]>();
  for (const { ref, local } of mapping.entries) {
    const k = key(local.chain, local.authSeq, local.insCode);
    const rl = refs.get(ref) ?? [];
    if (!rl.includes(k)) rl.push(k);
    refs.set(ref, rl);
    const lr = locals.get(k) ?? [];
    if (!lr.includes(ref)) lr.push(ref);
    locals.set(k, lr);
  }

  const loc = StructureElement.Location.create(structure);
  const allGroups: ResidueGroup[] = [];
  const groupsByKey = new Map<string, ResidueGroup[]>();
  for (const unit of structure.units) {
    if (!Unit.isAtomic(unit)) continue;
    const inUnit = new Map<string, ResidueGroup>();
    for (let i = 0; i < unit.elements.length; i++) {
      loc.unit = unit;
      loc.element = unit.elements[i]!;
      const chain = StructureProperties.chain.auth_asym_id(loc);
      const authSeq = StructureProperties.residue.auth_seq_id(loc);
      const insCode = (StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? "").trim();
      const k = key(chain, authSeq, insCode);
      let group = inUnit.get(k);
      if (!group) {
        const label = StructureProperties.residue.label_seq_id(loc);
        group = {
          key: k,
          chain,
          authSeq,
          insCode,
          labelSeqId: Number.isFinite(label) && label > 0 ? label : undefined,
          name: StructureProperties.residue.label_comp_id(loc),
          unit,
          indices: [],
          coords: [],
        };
        inUnit.set(k, group);
      }
      group.indices.push(i);
      group.coords.push(
        StructureProperties.atom.x(loc),
        StructureProperties.atom.y(loc),
        StructureProperties.atom.z(loc),
      );
    }
    for (const group of inUnit.values()) {
      allGroups.push(group);
      const arr = groupsByKey.get(group.key);
      if (arr) arr.push(group);
      else groupsByKey.set(group.key, [group]);
    }
  }
  const mappedGroup = new Map<string, ResidueGroup>();
  const duplicates = new Set<string>();
  for (const k of locals.keys()) {
    const arr = groupsByKey.get(k);
    if (!arr?.length) continue;
    mappedGroup.set(k, arr[0]!);
    if (arr.length > 1) duplicates.add(k);
  }
  const mappingChains = [...new Set(mapping.entries.map((entry) => entry.local.chain))];
  const chainResidues = new Map<string, ChainResidue[]>();
  for (const chain of mappingChains) {
    const collect = (requireLabel: boolean) => {
      const seen = new Set<string>();
      const residues: ChainResidue[] = [];
      for (const [groupKey, groups] of groupsByKey) {
        if (seen.has(groupKey)) continue;
        const group = groups[0]!;
        if (group.chain !== chain || group.name === "HOH") continue;
        if (requireLabel && group.labelSeqId == null) continue;
        seen.add(groupKey);
        residues.push({
          name: group.name,
          labelSeqId: group.labelSeqId,
          authSeq: group.authSeq,
          insCode: group.insCode,
        });
      }
      return residues;
    };
    const labeled = collect(true);
    const residues = labeled.length ? labeled : collect(false);
    if (residues.length) chainResidues.set(chain, residues);
  }
  const mappedChains = mappingChains.filter((chain) => chainResidues.has(chain));
  const homomer = detectHomomer(
    mappedChains.map((chain) => ({ chain, residues: chainResidues.get(chain)! })),
  );
  hub.describeStructure(id, {
    mappedChains,
    homomer: homomer.homomer,
    reason: homomer.reason,
  });

  const radius = NEIGHBOR_RADIUS;
  const radius2 = radius * radius;
  const distance2 = (a: number[], b: number[]) => {
    let best = Infinity;
    for (let i = 0; i < a.length; i += 3) {
      for (let j = 0; j < b.length; j += 3) {
        const dx = a[i]! - b[j]!;
        const dy = a[i + 1]! - b[j + 1]!;
        const dz = a[i + 2]! - b[j + 2]!;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < best) best = d;
      }
    }
    return best;
  };
  const chainOfKey = (k: string) => {
    try {
      return (JSON.parse(k) as [string, number, string])[0];
    } catch {
      return "";
    }
  };
  const cache = new Map<string, Resolved>();
  const resolve = (ref: number): Resolved => {
    const state = hub.linkState();
    const cacheKey = state.mode + ":" + (state.activeChain ?? "") + ":" + ref;
    const cached = cache.get(cacheKey);
    if (cached) return cached;
    const allKeys = refs.get(ref) ?? [];
    const keys =
      state.mode === "single" && state.activeChain
        ? allKeys.filter((k) => chainOfKey(k) === state.activeChain)
        : allKeys;
    const conflict =
      keys.some((k) => (locals.get(k)?.length ?? 0) > 1) || keys.some((k) => duplicates.has(k));
    const copies: Resolved["copies"] = [];
    const missing: string[] = [];
    for (const k of keys) {
      const group = mappedGroup.get(k);
      if (!group) {
        missing.push(k);
        continue;
      }
      if (duplicates.has(k)) continue;
      const neighbors: Resolved["copies"][number]["neighbors"] = [];
      for (const other of allGroups) {
        if (other === group || other.name === "HOH") continue;
        const d2 = distance2(group.coords, other.coords);
        if (d2 <= radius2 && d2 > 0.0001)
          neighbors.push({ group: other, distance: Math.round(Math.sqrt(d2) * 10) / 10 });
      }
      neighbors.sort((a, b) => a.distance - b.distance);
      copies.push({ group, neighbors });
    }
    const result = { copies, missing, conflict };
    cache.set(cacheKey, result);
    return result;
  };
  const provider = (ref: number): SiteCopy[] =>
    resolve(ref).copies.map(({ group, neighbors }) => ({
      chain: group.chain,
      authSeq: group.authSeq,
      insCode: group.insCode,
      labelSeqId: group.labelSeqId,
      residueName: group.name,
      neighbors: neighbors.map(({ group: n, distance }) => ({
        chain: n.chain,
        authSeq: n.authSeq,
        insCode: n.insCode,
        labelSeqId: n.labelSeqId,
        residueName: n.name,
        distance,
      })),
    }));
  hub.describe(id, provider);

  const toLoci = (groups: ResidueGroup[]) => {
    const byUnit = new Map<Unit, number[]>();
    for (const g of groups) {
      const arr = byUnit.get(g.unit) ?? [];
      arr.push(...g.indices);
      byUnit.set(g.unit, arr);
    }
    return StructureElement.Loci(
      structure,
      [...byUnit].map(([unit, indices]) => ({
        unit,
        indices: OrderedSet.ofSortedArray(
          SortedArray.ofSortedArray(
            [...new Set(indices)].sort((a, b) => a - b) as StructureElement.UnitIndex[],
          ),
        ),
      })),
    );
  };
  const manager = plugin.managers.interactivity.lociSelects;
  const highlights = plugin.managers.interactivity.lociHighlights;
  const clearVisual = () => {
    manager.deselectAll();
    highlights.clearHighlights();
  };
  const localSelect = (loci: StructureElement.Loci) => {
    clearVisual();
    manager.selectOnly({ loci }, false);
  };
  const applyRef = (ref: number, focus: boolean) => {
    const res = resolve(ref);
    const copies = res.copies.map((c) => c.group);
    if (!copies.length) return undefined;
    const loci = toLoci(copies);
    manager.deselectAll();
    manager.selectOnly({ loci }, false);
    const neighborGroups = new Map<string, ResidueGroup>();
    for (const copy of res.copies) {
      for (const n of copy.neighbors) {
        if (copies.includes(n.group)) continue;
        neighborGroups.set(n.group.unit.id + "|" + n.group.key, n.group);
      }
    }
    highlights.clearHighlights();
    if (neighborGroups.size)
      highlights.highlightOnly({ loci: toLoci([...neighborGroups.values()]) }, false);
    if (focus) plugin.managers.camera.focusLoci(loci);
    return loci;
  };
  const missingLabel = (missing: string[]) =>
    missing
      .map((k) => {
        const [chain, n, ins] = JSON.parse(k) as [string, number, string];
        return chain + ":" + n + (ins ?? "");
      })
      .join(", ");

  let switching = false;
  const clicks = plugin.behaviors.interaction.click.subscribe(({ current }) => {
    const loci = current.loci;
    const atomic = StructureElement.Loci.is(loci)
      ? loci.elements[0] && Unit.isAtomic(loci.elements[0].unit)
      : false;
    const first = StructureElement.Loci.is(loci) ? loci.elements[0] : undefined;
    const raw = {
      tool: "mol",
      kind: "click",
      id,
      lociKind: loci.kind,
      elements: StructureElement.Loci.is(loci) ? loci.elements.length : 0,
      count: atomic ? OrderedSet.size(first!.indices) : 0,
      start:
        atomic && OrderedSet.size(first!.indices)
          ? (() => {
              loc.unit = first!.unit;
              loc.element = first!.unit.elements[OrderedSet.start(first!.indices)]!;
              return key(
                StructureProperties.chain.auth_asym_id(loc),
                StructureProperties.residue.auth_seq_id(loc),
                StructureProperties.residue.pdbx_PDB_ins_code(loc),
              );
            })()
          : undefined,
    };
    const done = (result: string, ref?: number) => trace({ ...raw, result, ref });
    if (!StructureElement.Loci.is(loci)) return done("ignored");
    if (!first || !Unit.isAtomic(first.unit) || !OrderedSet.size(first.indices)) {
      localSelect(loci);
      hub.rejectSource(id, "ambiguous", { key: "science.reason.ambiguousPick" });
      return done("ambiguous");
    }
    const keyOf = (index: number) => {
      loc.unit = first.unit;
      loc.element = first.unit.elements[index]!;
      return key(
        StructureProperties.chain.auth_asym_id(loc),
        StructureProperties.residue.auth_seq_id(loc),
        StructureProperties.residue.pdbx_PDB_ins_code(loc),
      );
    };
    const k = keyOf(OrderedSet.start(first.indices));
    if (
      loci.elements.length !== 1 ||
      k !== keyOf(OrderedSet.max(first.indices))
    ) {
      localSelect(loci);
      hub.rejectSource(id, "ambiguous", { key: "science.reason.ambiguousPick" });
      return done("ambiguous");
    }
    const matchingRefs = locals.get(k);
    if (!matchingRefs?.length) {
      localSelect(loci);
      hub.rejectSource(id, "unmapped", {
        key: "science.reason.unmappedResidue",
        params: { residue: residueName(k) },
      });
      const local = groupsByKey.get(k);
      if (local?.length === 1) {
        const group = local[0]!;
        hub.recordPick({ id, residue: { chain: group.chain, authSeq: group.authSeq, insCode: group.insCode,
          labelSeqId: group.labelSeqId, residueName: group.name } });
      }
      return done("unmapped");
    }
    if (matchingRefs.length > 1 || duplicates.has(k)) {
      localSelect(loci);
      hub.rejectSource(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
      return done("ambiguous");
    }
    const ref = matchingRefs[0]!;
    const clickedChain = chainOfKey(k);
    const clickState = hub.linkState();
    if (
      clickState.mode === "single" &&
      clickedChain !== clickState.activeChain &&
      clickState.mappedChains.includes(clickedChain)
    ) {
      switching = true;
      try {
        hub.setActiveChain(clickedChain);
      } finally {
        switching = false;
      }
    }
    const res = resolve(ref);
    if (res.conflict) {
      localSelect(loci);
      hub.rejectSource(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
      return done("ambiguous");
    }
    if (!res.copies.length) {
      localSelect(loci);
      hub.rejectSource(id, "unmapped", {
        key: "science.reason.unmappedResidue",
        params: { residue: residueName(k) },
      });
      return done("unmapped");
    }
    applyRef(ref, true);
    hub.select(id, ref);
    const group = mappedGroup.get(k);
    if (group) hub.recordPick({
      id, referencePosition: ref, anchorSha256: mapping.anchorSha256,
      residue: { chain: group.chain, authSeq: group.authSeq, insCode: group.insCode,
        labelSeqId: group.labelSeqId, residueName: group.name },
    });
    if (res.missing.length)
      hub.report(id, "partial", {
        key: "science.reason.missingCopies",
        params: { copies: missingLabel(res.missing) },
      });
    return done("mapped", ref);
  });

  const off = hub.bind(
    id,
    (event) => {
      const rec = (result: string, ref?: number) =>
        trace({
          tool: "mol",
          kind: "receive",
          id,
          intent: event.intent,
          keys: [...event.keys],
          result,
          ref,
        });
      clearVisual();
      if (event.intent === "clear") return rec("clear");
      if (event.keys.length !== 1) {
        hub.report(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
        return rec("ambiguous");
      }
      const ref = Number(event.keys[0]);
      if (!refs.get(ref)?.length) {
        hub.report(id, "unmapped", { key: "science.reason.molMissing" });
        return rec("unmapped");
      }
      const res = resolve(ref);
      if (res.conflict) {
        hub.report(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
        return rec("ambiguous");
      }
      if (!res.copies.length) {
        const state = hub.linkState();
        const reason =
          state.mode === "single" &&
          state.activeChain &&
          !(refs.get(ref) ?? []).some((k) => chainOfKey(k) === state.activeChain)
            ? {
                key: "science.reason.chainUnmapped",
                params: { chain: state.activeChain, residue: ref },
              }
            : { key: "science.reason.molMissing" };
        hub.report(id, "unmapped", reason);
        return rec("unmapped");
      }
      applyRef(ref, event.intent === "focus");
      if (res.missing.length) {
        hub.report(id, "partial", {
          key: "science.reason.missingCopies",
          params: { copies: missingLabel(res.missing) },
        });
        return rec("partial", ref);
      }
      hub.report(id, "mapped");
      return rec("mapped", ref);
    },
    mapping.anchorSha256,
  );
  const offLink = hub.subscribeLinkState(() => {
    if (switching) return;
    clearVisual();
    const event = hub.currentEvent();
    if (!event || event.intent === "clear") {
      hub.report(id, undefined);
      return;
    }
    if (event.keys.length !== 1) {
      hub.report(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
      return;
    }
    const ref = Number(event.keys[0]);
    if (!Number.isSafeInteger(ref) || ref < 1) return;
    const res = resolve(ref);
    if (res.conflict) {
      hub.report(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
      return;
    }
    if (!res.copies.length) {
      const state = hub.linkState();
      const reason =
        state.mode === "single" &&
        state.activeChain &&
        !(refs.get(ref) ?? []).some((k) => chainOfKey(k) === state.activeChain)
          ? {
              key: "science.reason.chainUnmapped",
              params: { chain: state.activeChain, residue: ref },
            }
          : { key: "science.reason.molMissing" };
      hub.report(id, "unmapped", reason);
      return;
    }
    applyRef(ref, event.intent === "focus");
    if (res.missing.length) {
      hub.report(id, "partial", {
        key: "science.reason.missingCopies",
        params: { copies: missingLabel(res.missing) },
      });
    } else hub.report(id, "mapped");
  });
  signal.addEventListener(
    "abort",
    () => {
      off();
      offLink();
      clicks.unsubscribe();
      hub.describe(id, undefined);
      hub.describeStructure(id, undefined);
    },
    { once: true },
  );
}

/** An unlinked structure still has a meaningful local residue coordinate. */
export function observeLocalStructurePick(handle: MolstarViewerHandle, hub: CoordinateHub, id: string, signal: AbortSignal) {
  if (signal.aborted) return;
  const plugin = handle.viewer.plugin;
  const clicks = plugin.behaviors.interaction.click.subscribe(({ current }) => {
    const loci = current.loci;
    if (!StructureElement.Loci.is(loci) || loci.elements.length !== 1) { hub.recordPick(undefined); return; }
    const element = loci.elements[0];
    if (!element || !Unit.isAtomic(element.unit) || !OrderedSet.size(element.indices)) { hub.recordPick(undefined); return; }
    const loc = StructureElement.Location.create(loci.structure);
    loc.unit = element.unit;
    const read = (index: number) => {
      loc.element = element.unit.elements[index]!;
      return {
        chain: StructureProperties.chain.auth_asym_id(loc),
        authSeq: StructureProperties.residue.auth_seq_id(loc),
        insCode: (StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? "").trim(),
        residueName: StructureProperties.residue.label_comp_id(loc),
      };
    };
    const first = read(OrderedSet.start(element.indices));
    const last = read(OrderedSet.max(element.indices));
    hub.recordPick(JSON.stringify(first) === JSON.stringify(last) ? { id, residue: first } : undefined);
  });
  signal.addEventListener("abort", () => { clicks.unsubscribe(); if (hub.pickedResidue()?.id === id) hub.recordPick(undefined); }, { once: true });
}
