import type { ReferenceEvent, MappingResult } from "seqloom/host";
import { trace } from "./trace";

export type Status = MappingResult["status"] | "unverified" | "verifying" | undefined;
export type Reason = { key: string; params?: Record<string, string | number> };
export const NEIGHBOR_RADIUS = 5;
export type LinkMode = "single" | "multi";
export type StructureInfo = {
  mappedChains: string[];
  homomer: boolean;
  reason?: "multiNeedsCopies" | "notHomomer";
};
export type LinkState = {
  mode: LinkMode;
  activeChain?: string;
  mappedChains: string[];
  homomerEligible: boolean;
  homomerReason?: Reason;
};
export type ResidueCopy = {
  chain: string;
  authSeq: number;
  insCode: string;
  labelSeqId?: number;
  residueName?: string;
};
export type NeighborResidue = ResidueCopy & { distance: number };
export type SiteCopy = ResidueCopy & { neighbors: NeighborResidue[]; panelId?: string; sourceLabel?: string };
export type PickedResidue = { id: string; residue: ResidueCopy; referencePosition?: number; anchorSha256?: string };
type SiteProvider = (ref: number) => SiteCopy[];
type Subscriber = {
  receive: (e: ReferenceEvent) => void;
  hash: string;
  invalid: boolean;
  outcome?: Status;
  reason?: Reason;
};
type StatusCallback = (id: string, status: Status, reason?: Reason) => void;

export class CoordinateHub {
  private listeners = new Map<string, Subscriber>();
  private providers = new Map<string, SiteProvider>();
  private structures = new Map<string, StructureInfo>();
  private siteListeners = new Set<() => void>();
  private selectionListeners = new Set<() => void>();
  subscribeSelection(listener: () => void) {
    this.selectionListeners.add(listener);
    return () => { this.selectionListeners.delete(listener); };
  }
  private selectionChanged() { for (const listener of this.selectionListeners) listener(); }
  private metadataListeners = new Set<() => void>();
  private panelLabels: Record<string, string> = {};
  describePanelLabels(labels: Record<string, string>) { this.panelLabels = labels; }
  private columns = new Map<string, string[]>();
  private anchorSources = new Map<string, string>();
  private pick?: PickedResidue;
  private restore?: { hash: string; pos: number };
  describeTable(id: string, columns?: string[]) {
    if (columns) this.columns.set(id, columns);
    else this.columns.delete(id);
    for (const cb of this.metadataListeners) cb();
  }
  describeAnchor(id: string, hash?: string) {
    if (hash) this.anchorSources.set(id, hash);
    else this.anchorSources.delete(id);
    for (const cb of this.metadataListeners) cb();
  }
  tableColumns() { return Object.fromEntries(this.columns); }
  anchors() { return [...this.anchorSources].map(([id, hash]) => ({ id, hash })); }
  subscribeMetadata(cb: () => void) {
    this.metadataListeners.add(cb);
    return () => { this.metadataListeners.delete(cb); };
  }
  pickedResidue(_serial?: number) { return this.pick; }
  recordPick(pick?: PickedResidue) {
    this.pick = pick;
    for (const cb of this.siteListeners) cb();
  }
  resetSelection() {
    this.restore = undefined;
    this.requestedMode = undefined;
    this.requestedChain = undefined;
    this.invalidate();
    this.notifyLinks();
  }
  restoreSelection(state: { mode?: LinkMode; chain?: string; hash?: string; pos?: number }) {
    this.requestedMode = state.mode;
    this.requestedChain = state.chain;
    if (state.hash && state.pos && Number.isSafeInteger(state.pos) && state.pos > 0) {
      this.restore = { hash: state.hash, pos: state.pos };
      this.replayRestore();
    }
    this.notifyLinks();
  }
  selectionState() {
    const links = this.linkState();
    const pos = this.restore?.pos ?? Number(this.current?.event.keys[0]);
    return { mode: this.requestedMode ?? links.mode, chain: this.requestedChain ?? links.activeChain,
      hash: this.restore?.hash ?? this.current?.hash, pos: Number.isSafeInteger(pos) && pos > 0 ? pos : undefined };
  }
  private replayRestore() {
    const saved = this.restore;
    if (!saved || this.blocked()) return;
    const first = [...this.listeners.entries()].find(([, member]) => member.hash === saved.hash);
    if (!first) return;
    this.restore = undefined;
    const event: ReferenceEvent = { anchorSpace: "bio.seq.ref@1", intent: "select", keys: [saved.pos] };
    this.current = { hash: saved.hash, event };
    for (const member of this.listeners.values()) member.receive(event);
    this.refresh();
  }
  private linkListeners = new Set<() => void>();
  private requestedMode?: LinkMode;
  private requestedChain?: string;
  private status: StatusCallback;
  constructor(status: StatusCallback) {
    this.status = status;
  }
  private blocked() {
    const members = [...this.listeners.values()];
    return members.some((m) => m.invalid || m.hash !== members[0]?.hash);
  }
  private current?: { hash: string; event: ReferenceEvent };
  private clearing = false;
  describe(id: string, provider?: SiteProvider) {
    if (provider) this.providers.set(id, provider);
    else this.providers.delete(id);
    for (const listener of this.siteListeners) listener();
  }
  subscribeSites(listener: () => void) {
    this.siteListeners.add(listener);
    return () => {
      this.siteListeners.delete(listener);
    };
  }
  private computedLinkState(): LinkState {
    const mappedChains = new Set<string>();
    for (const info of this.structures.values())
      for (const chain of info.mappedChains) mappedChains.add(chain);
    const chains = [...mappedChains].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const infos = [...this.structures.values()].filter((info) => info.mappedChains.length > 0);
    const homomerEligible =
      infos.length > 0 && chains.length >= 2 && infos.every((info) => info.homomer);
    let homomerReason: Reason | undefined;
    if (infos.length > 0 && !homomerEligible)
      homomerReason =
        chains.length < 2
          ? { key: "science.reason.multiNeedsCopies" }
          : { key: "science.reason.notHomomer" };
    const mode: LinkMode = homomerEligible ? (this.requestedMode ?? "multi") : "single";
    const activeChain =
      this.requestedChain && chains.includes(this.requestedChain)
        ? this.requestedChain
        : chains[0];
    return { mode, activeChain, mappedChains: chains, homomerEligible, homomerReason };
  }
  private notifyLinks() {
    for (const listener of this.linkListeners) listener();
    for (const listener of this.siteListeners) listener();
  }
  describeStructure(id: string, info?: StructureInfo) {
    if (info) this.structures.set(id, info);
    else this.structures.delete(id);
    this.notifyLinks();
  }
  linkState(): LinkState {
    return this.computedLinkState();
  }
  subscribeLinkState(listener: () => void) {
    this.linkListeners.add(listener);
    return () => {
      this.linkListeners.delete(listener);
    };
  }
  setMode(mode: LinkMode) {
    if (mode === "multi" && !this.computedLinkState().homomerEligible) return;
    if (this.requestedMode === mode) return;
    this.requestedMode = mode;
    this.notifyLinks();
  }
  setActiveChain(chain: string) {
    if (!this.computedLinkState().mappedChains.includes(chain)) return;
    if (this.computedLinkState().activeChain === chain) return;
    this.requestedChain = chain;
    this.notifyLinks();
  }
  currentEvent(): ReferenceEvent | undefined {
    return this.current?.event;
  }
  sites(ref: number): SiteCopy[] {
    const state = this.computedLinkState();
    const copies: SiteCopy[] = [];
    const seen = new Set<string>();
    for (const [panelId, provider] of this.providers) {
      for (const copy of provider(ref)) {
        if (state.mode === "single" && state.activeChain && copy.chain !== state.activeChain) continue;
        const key = JSON.stringify([panelId, copy.chain, copy.authSeq, copy.insCode]);
        if (seen.has(key)) continue;
        seen.add(key);
        copies.push({ ...copy, panelId, sourceLabel: this.panelLabels[panelId] });
      }
    }
    return copies;
  }
  // A local pick with no reference coordinate supersedes the shared selection.
  // A target failing to display a valid coordinate only reports its own outcome.
  rejectSource(id: string, status: "unmapped" | "ambiguous", reason?: Reason) {
    if (this.clearing || !this.listeners.has(id)) return;
    this.invalidate(id);
    this.report(id, status, reason);
  }
  invalidate(preserveLocal?: string) {
    if (this.clearing) return;
    this.restore = undefined;
    this.recordPick(undefined);
    const hadSelection = !!this.current;
    this.current = undefined;
    this.clearing = true;
    try {
      for (const [id, member] of this.listeners) {
        member.outcome = undefined;
        member.reason = undefined;
        if (hadSelection && id !== preserveLocal)
          member.receive({ anchorSpace: "bio.seq.ref@1", intent: "clear", keys: [] });
      }
    } finally {
      this.clearing = false;
    }
    this.refresh();
    this.selectionChanged();
  }
  private display(member: Subscriber) {
    return member.outcome === "mapped" && (!this.current || this.listeners.size < 2)
      ? undefined
      : member.outcome;
  }
  private emitStatus(id: string, status: Status, reason?: Reason) {
    if (reason) this.status(id, status, reason);
    else this.status(id, status);
  }
  private show(id: string, member: Subscriber, stale: boolean) {
    const shown = stale ? "stale" : this.display(member);
    if (shown === undefined) this.status(id, undefined);
    else if (stale)
      this.emitStatus(id, shown, {
        key: member.invalid ? "science.reason.sourceChanged" : "science.reason.anchorMismatch",
      });
    else this.emitStatus(id, shown, shown === member.outcome ? member.reason : undefined);
  }
  private refresh() {
    const stale = this.blocked();
    for (const [id, member] of this.listeners) this.show(id, member, stale);
  }
  bind(id: string, receive: Subscriber["receive"], hash: string) {
    const member = { receive, hash, invalid: false };
    this.listeners.set(id, member);
    trace({ tool: "hub", kind: "bind", id, listeners: this.listeners.size, blocked: this.blocked(), hash: hash.slice(0, 6) });
    if (this.blocked() || (this.current && this.current.hash !== hash)) this.invalidate();
    else if (this.current) receive({ ...this.current.event, intent: "select" });
    this.replayRestore();
    this.refresh();
    return () => {
      if (this.listeners.get(id) !== member) return;
      this.listeners.delete(id);
      if (this.pick?.id === id) this.recordPick(undefined);
      trace({ tool: "hub", kind: "unbind", id, listeners: this.listeners.size });
      this.status(id, undefined);
      if (!this.listeners.size) this.current = undefined;
      this.refresh();
    };
  }
  report(id: string, status: Status, reason?: Reason) {
    if (this.clearing) return;
    const member = this.listeners.get(id);
    if (member && (status === "stale" || (member.invalid && status === "mapped"))) {
      member.invalid = status === "stale";
      member.reason = reason;
      this.invalidate();
      return;
    }
    if (!member) {
      this.emitStatus(id, status, reason);
      return;
    }
    member.outcome = status;
    member.reason = reason;
    this.show(id, member, this.blocked());
  }
  emit(id: string, event: ReferenceEvent) {
    if (this.clearing) return;
    if (event.anchorSpace !== "bio.seq.ref@1" || !this.listeners.has(id)) return;
    if (this.blocked()) {
      this.refresh();
      return;
    }
    this.restore = undefined;
    this.recordPick(undefined);
    if (event.intent === "clear") {
      this.current = undefined;
      this.clearing = true;
      try {
        for (const member of this.listeners.values()) {
          member.outcome = undefined;
          member.reason = undefined;
          member.receive(event);
        }
      } finally {
        this.clearing = false;
      }
      this.refresh();
      this.selectionChanged();
      return;
    }
    this.current = { hash: this.listeners.get(id)!.hash, event };
    for (const [key, member] of this.listeners) {
      member.outcome = key === id ? "mapped" : undefined;
      member.reason = undefined;
    }
    this.refresh();
    for (const [target, member] of this.listeners) {
      if (!this.current) break;
      if (target !== id) member.receive(event);
    }
    for (const listener of this.siteListeners) listener();
    this.selectionChanged();
    trace({
      tool: "hub",
      kind: "emit",
      id,
      intent: event.intent,
      keys: [...event.keys],
      current: !!this.current,
      outcomes: [...this.listeners].map(([key, member]) => [key, member.outcome]),
    });
  }
  select(id: string, pos: number) {
    trace({ tool: "hub", kind: "select", id, pos });
    if (!Number.isSafeInteger(pos) || pos < 1)
      return this.rejectSource(id, "unmapped", { key: "science.reason.invalidPosition" });
    this.emit(id, { anchorSpace: "bio.seq.ref@1", keys: [pos], intent: "focus" });
  }
}
