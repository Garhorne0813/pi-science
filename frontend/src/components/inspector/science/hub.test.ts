import { it, expect, vi } from "vitest";
import { CoordinateHub } from "./hub";
import { previewKindForName } from "@/lib/artifacts/artifacts";
it("keeps ambiguous FASTA in text preview", () => {
  for (const ext of ["A3M", "aln", "sto", "afa", "stockholm"])
    expect(previewKindForName("sample." + ext)).toBe("msa");
  expect(previewKindForName("sample.fasta")).toBe("text");
});
it("routes one-based positions without echoes and refuses mismatched anchors", () => {
  const status = vi.fn(),
    msa = vi.fn(),
    mol = vi.fn(),
    table = vi.fn();
  const hub = new CoordinateHub(status);
  hub.bind("msa", msa, "a");
  hub.bind("table", table, "a");
  const off = hub.bind("mol", mol, "b");
  hub.select("table", 2);
  expect(msa).not.toHaveBeenCalled();
  expect(status).toHaveBeenCalledWith("mol", "stale", {
    key: "science.reason.anchorMismatch",
  });
  off();
  hub.bind("mol", mol, "a");
  hub.select("table", 2);
  expect(msa).toHaveBeenCalledWith({ anchorSpace: "bio.seq.ref@1", keys: [2], intent: "focus" });
  expect(mol).toHaveBeenCalledTimes(1);
  expect(table).not.toHaveBeenCalled();
  hub.select("msa", 0);
  expect(table).toHaveBeenCalledExactlyOnceWith({
    anchorSpace: "bio.seq.ref@1",
    keys: [],
    intent: "clear",
  });
});

it("pauses a changed reference and clears status when a panel leaves", () => {
  const status = vi.fn(),
    table = vi.fn(),
    hub = new CoordinateHub(status);
  hub.bind("msa", vi.fn(), "a");
  const off = hub.bind("table", table, "a");
  hub.report("msa", "stale");
  hub.select("msa", 1);
  expect(table).not.toHaveBeenCalled();
  hub.report("msa", "mapped");
  hub.select("msa", 1);
  expect(table).toHaveBeenCalledOnce();
  off();
  expect(status).toHaveBeenCalledWith("table", undefined);
  expect(status).toHaveBeenLastCalledWith("msa", undefined);
  hub.bind("table", table, "b");
  hub.select("msa", 1);
  hub.report("msa", "mapped");
  expect(status).toHaveBeenLastCalledWith("msa", "stale", {
    key: "science.reason.anchorMismatch",
  });
  expect(table).toHaveBeenCalledTimes(2);
  expect(table).toHaveBeenLastCalledWith(expect.objectContaining({ intent: "clear", keys: [] }));
});

it("replays only a current selection and clears changed bindings without echo", () => {
  const hub = new CoordinateHub(vi.fn()),
    receive = vi.fn();
  hub.bind("a", vi.fn(), "same");
  const off = hub.bind("b", receive, "same");
  hub.select("a", 42);
  off();
  const restored = vi.fn();
  hub.bind("b", restored, "same");
  expect(restored).toHaveBeenCalledWith(expect.objectContaining({ keys: [42], intent: "select" }));
  hub.report("a", "stale");
  expect(restored).toHaveBeenLastCalledWith(expect.objectContaining({ keys: [], intent: "clear" }));
  hub.report("a", "mapped");
  const other = vi.fn();
  hub.bind("c", other, "same");
  expect(other).not.toHaveBeenCalled();
  hub.select("a", 1);
  hub.bind("wrong", vi.fn(), "other");
  expect(other).toHaveBeenLastCalledWith(expect.objectContaining({ intent: "clear" }));
});

it.each(["unmapped", "ambiguous"] as const)(
  "drops replay after a local %s pick without clearing the source",
  (failure) => {
    const results = new Map(),
      source = vi.fn(),
      target = vi.fn();
    const hub = new CoordinateHub((key, status) => results.set(key, status));
    hub.bind("source", source, "hash");
    const off = hub.bind("target", target, "hash");
    hub.select("source", 42);
    hub.rejectSource("source", failure);
    expect(source).not.toHaveBeenCalled();
    expect(target).toHaveBeenLastCalledWith(expect.objectContaining({ intent: "clear" }));
    expect(results.get("source")).toBe(failure);
    expect(results.get("target")).toBeUndefined();
    off();
    const resumed = vi.fn();
    hub.bind("target", resumed, "hash");
    expect(resumed).not.toHaveBeenCalled();
  },
);
it.each(["mapped", "unmapped", "ambiguous"] as const)(
  "restores both outcomes when a %s target returns",
  (outcome) => {
    const results = new Map(),
      hub = new CoordinateHub((key, status) => results.set(key, status));
    const receive = vi.fn(() => hub.report("target", outcome));
    hub.bind("source", vi.fn(), "hash");
    const off = hub.bind("target", receive, "hash");
    hub.select("source", 42);
    off();
    expect(results.get("source")).toBeUndefined();
    hub.bind("target", receive, "hash");
    expect(receive).toHaveBeenLastCalledWith(
      expect.objectContaining({ intent: "select", keys: [42] }),
    );
    expect(results.get("source")).toBe("mapped");
    expect(results.get("target")).toBe(outcome);
    const other = vi.fn();
    hub.bind("other", other, "hash");
    expect(other).toHaveBeenCalledWith(expect.objectContaining({ keys: [42] }));
  },
);

it("carries a reason for unmapped picks and clears it on the next mapped selection", () => {
  const results = new Map<string, { status: unknown; reason?: unknown }>();
  const hub = new CoordinateHub((id, status, reason) => results.set(id, { status, reason }));
  hub.bind("source", vi.fn(), "a");
  hub.bind("target", vi.fn(), "a");
  hub.select("source", 2);
  hub.rejectSource("source", "unmapped", {
    key: "science.reason.unmappedResidue",
    params: { residue: "E:234" },
  });
  expect(results.get("source")).toEqual({
    status: "unmapped",
    reason: { key: "science.reason.unmappedResidue", params: { residue: "E:234" } },
  });
  expect(results.get("target")).toEqual({ status: undefined, reason: undefined });
  hub.select("source", 2);
  expect(results.get("target")).toEqual({ status: undefined, reason: undefined });
  expect(results.get("source")).toEqual({ status: "mapped", reason: undefined });
});

it("keeps a target miss reason without clearing the other panels", () => {
  const results = new Map<string, { status: unknown; reason?: unknown }>();
  const source = vi.fn();
  const hub = new CoordinateHub((id, status, reason) => results.set(id, { status, reason }));
  hub.bind("source", source, "a");
  hub.bind(
    "target",
    (event) => {
      source(event);
      hub.report("target", "unmapped", {
        key: "science.reason.tableMissing",
        params: { residue: "70" },
      });
    },
    "a",
  );
  hub.select("source", 70);
  expect(source).toHaveBeenCalledWith(expect.objectContaining({ keys: [70], intent: "focus" }));
  expect(results.get("source")).toEqual({ status: "mapped", reason: undefined });
  expect(results.get("target")).toEqual({
    status: "unmapped",
    reason: { key: "science.reason.tableMissing", params: { residue: "70" } },
  });
});

it("broadcasts an explicit clear even when no shared selection is current", () => {
  const status = vi.fn();
  const target = vi.fn();
  const hub = new CoordinateHub(status);
  hub.bind("source", vi.fn(), "a");
  hub.bind("target", target, "a");
  hub.emit("source", { anchorSpace: "bio.seq.ref@1", keys: [], intent: "clear" });
  expect(target).toHaveBeenCalledExactlyOnceWith({
    anchorSpace: "bio.seq.ref@1",
    keys: [],
    intent: "clear",
  });
  expect(status).toHaveBeenCalledWith("source", undefined);
  expect(status).toHaveBeenCalledWith("target", undefined);
});

it("keeps same numbered residues in different structure panels distinct", () => {
  const hub = new CoordinateHub(() => {});
  const onSites = vi.fn();
  const off = hub.subscribeSites(onSites);
  const copyA = {
    chain: "A",
    authSeq: 219,
    insCode: "",
    labelSeqId: 227,
    residueName: "ASP",
    neighbors: [],
  };
  hub.describe("molecule", (ref) => (ref === 219 ? [copyA, { ...copyA, chain: "B" }] : []));
  expect(hub.sites(219)).toHaveLength(2);
  expect(onSites).toHaveBeenCalledTimes(1);
  hub.describe("table", (ref) => (ref === 219 ? [{ ...copyA, residueName: "ALA" }] : []));
  expect(hub.sites(219).map((copy) => [copy.panelId, copy.chain, copy.residueName])).toEqual([
    ["molecule", "A", "ASP"], ["molecule", "B", "ASP"], ["table", "A", "ALA"],
  ]);
  hub.describe("molecule", undefined);
  hub.describe("table", undefined);
  expect(hub.sites(219)).toEqual([]);
  off();
  hub.describe("other", (ref) => (ref === 219 ? [copyA] : []));
  expect(onSites).toHaveBeenCalledTimes(4);
});

it("derives multi-chain availability from structure metadata and filters sites by mode and chain", () => {
  const hub = new CoordinateHub(() => {});
  const copy = (chain: string) => ({
    chain,
    authSeq: 219,
    insCode: "",
    labelSeqId: 227,
    residueName: "ASP",
    neighbors: [],
  });
  hub.describe("mol", (ref) => (ref === 219 ? [copy("A"), copy("B")] : []));
  hub.describeStructure("mol", { mappedChains: ["B", "A"], homomer: true });
  expect(hub.linkState()).toEqual({
    mode: "multi",
    activeChain: "A",
    mappedChains: ["A", "B"],
    homomerEligible: true,
    homomerReason: undefined,
  });
  expect(hub.sites(219).map((site) => site.chain)).toEqual(["A", "B"]);
  const changes = vi.fn();
  const off = hub.subscribeLinkState(changes);
  hub.setMode("single");
  expect(hub.linkState().mode).toBe("single");
  expect(hub.sites(219).map((site) => site.chain)).toEqual(["A"]);
  hub.setActiveChain("B");
  expect(hub.linkState().activeChain).toBe("B");
  expect(hub.sites(219).map((site) => site.chain)).toEqual(["B"]);
  hub.setMode("multi");
  expect(hub.sites(219).map((site) => site.chain)).toEqual(["A", "B"]);
  expect(changes).toHaveBeenCalled();
  off();
  hub.describeStructure("mol", undefined);
  expect(hub.linkState().mappedChains).toEqual([]);
});

it("disables multi-chain mode with a reason for non-homomers and single mapped chains", () => {
  const hub = new CoordinateHub(() => {});
  hub.describeStructure("hetero", {
    mappedChains: ["A", "B"],
    homomer: false,
    reason: "notHomomer",
  });
  expect(hub.linkState()).toMatchObject({
    mode: "single",
    activeChain: "A",
    homomerEligible: false,
    homomerReason: { key: "science.reason.notHomomer" },
  });
  hub.setMode("multi");
  expect(hub.linkState().mode).toBe("single");
  hub.describeStructure("hetero", {
    mappedChains: ["A"],
    homomer: false,
    reason: "multiNeedsCopies",
  });
  expect(hub.linkState()).toMatchObject({
    mode: "single",
    homomerEligible: false,
    homomerReason: { key: "science.reason.multiNeedsCopies" },
  });
});

it("restores a persisted selection only for its exact reference hash", () => {
  const hub = new CoordinateHub(() => {});
  hub.restoreSelection({ hash: "matching", pos: 219, mode: "single", chain: "A" });
  const receive = vi.fn();
  hub.bind("structure", receive, "matching");
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ intent: "select", keys: [219] }));
  const mismatched = vi.fn();
  hub.bind("other", mismatched, "different");
  expect(mismatched).not.toHaveBeenCalledWith(expect.objectContaining({ keys: [219] }));
  expect(hub.currentEvent()).toBeUndefined();
});
