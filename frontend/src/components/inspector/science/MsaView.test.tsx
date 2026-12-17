// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import i18n, { i18nReady } from "@/i18n";
import { CoordinateHub } from "./hub";
import { MsaView } from "./MsaView";

await i18nReady;

const { mountMsa, bindReference } = vi.hoisted(() => ({
  mountMsa: vi.fn(),
  bindReference: vi.fn((..._args: unknown[]) => ({ dispose: vi.fn() })),
}));
vi.mock("seqloom/host", () => ({ mountMsa, bindReference }));
vi.mock("seqloom/viewer", () => ({ BREAKPOINT_STUDIO_PX: 1100 }));
vi.mock("seqloom/worker/entry?worker", () => ({ default: class {} }));

type Callback = (event: { type: string; reason?: string }) => void;

function fakePanel() {
  let listener: Callback | undefined;
  return {
    ready: Promise.resolve({
      getRowSequenceIdentity: () => ({ sha256: "b".repeat(64) }),
      source: { sha256: "a".repeat(64) },
      rows: [{ id: "row-1" }],
    }),
    dispatch: vi.fn(),
    subscribe: (fn: Callback) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    dispose: vi.fn(),
    snapshot: vi.fn(() => ({ view: { schemaVersion: 1 } as never, nameWidth: 120 })),
    names: { resize: vi.fn(), width: 120 },
    controller: {
      model: null as null | { resolveColumnToResidue: () => { status: "mapped"; value: number } },
      referenceRow: 0,
      inspectSelection: vi.fn(() => null as null | Record<string, unknown>),
    },
    emit: (event: { type: string; reason?: string }) => listener?.(event),
  };
}

let width = 800;
const resizeCallbacks: Array<() => void> = [];

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mountMsa.mockReset();
  bindReference.mockClear();
  resizeCallbacks.length = 0;
});

function setup(next: number) {
  width = next;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

it("drops SeqLoom sidebars and narrows the name column in the workbench", async () => {
  setup(800);
  const panel = fakePanel();
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  const options = mountMsa.mock.calls[0]![1] as Record<string, unknown>;
  expect(options.presentation).toBe("auto");
  expect(options.features).toEqual({ sidebar: false, inspector: false });
  expect(panel.names.resize).toHaveBeenCalledWith(120);
});

it("keeps the original SeqLoom studio when the panel is wide enough", async () => {
  setup(1200);
  const panel = fakePanel();
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  const options = mountMsa.mock.calls[0]![1] as Record<string, unknown>;
  expect(options.presentation).toBe("auto");
  expect(options.features).toBeUndefined();
  expect(panel.names.resize).toHaveBeenCalledWith(120);
});

it("keeps the no-chrome layout below the 1100px boundary", async () => {
  setup(1099);
  const panel = fakePanel();
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  const options = mountMsa.mock.calls[0]![1] as Record<string, unknown>;
  expect(options.presentation).toBe("auto");
  expect(options.features).toEqual({ sidebar: false, inspector: false });
});

it("switches to studio chrome at exactly the 1100px boundary", async () => {
  setup(1100);
  const panel = fakePanel();
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  const options = mountMsa.mock.calls[0]![1] as Record<string, unknown>;
  expect(options.presentation).toBe("auto");
  expect(options.features).toBeUndefined();
});

it("remounts into studio at the breakpoint and carries the view state", async () => {
  setup(800);
  const narrow = fakePanel();
  const wide = fakePanel();
  mountMsa.mockReturnValueOnce(narrow).mockReturnValueOnce(wide);
  const hub = new CoordinateHub(() => {});
  render(<MsaView filename="demo.a3m" text=">a\nAC" hub={hub} id="panel-1" />);
  await waitFor(() => expect(bindReference).toHaveBeenCalled());
  width = 1200;
  await act(async () => {
    for (const callback of resizeCallbacks) callback();
  });
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(2));
  const options = mountMsa.mock.calls[1]![1] as Record<string, unknown>;
  expect(options.features).toBeUndefined();
  expect(options.ephemeralState).toEqual({ view: { schemaVersion: 1 }, nameWidth: 120 });
  expect(narrow.dispose).toHaveBeenCalled();
});

it("opens the site details drawer on demand from the footer", async () => {
  setup(800);
  const panel = fakePanel();
  panel.controller.inspectSelection.mockReturnValue({
    rowName: "1LVM_A",
    column: 12,
    residuePosition: 219,
    symbol: "D",
    columnStats: { consensus: "D", conservation: 0.8, nonGapCoverage: 0.9, entropy: 1.2 },
  });
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  await act(async () => {
    panel.emit({ type: "selection.changed" });
  });
  expect(screen.queryByLabelText("Site details")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(screen.getByLabelText("Site details")).toBeInTheDocument();
  expect(screen.getByText(/Consensus D/)).toBeInTheDocument();
  expect(screen.getByText(/Conservation 80%/)).toBeInTheDocument();
});

it("reports the picked site in a footer line instead of SeqLoom's inspector", async () => {
  setup(800);
  const panel = fakePanel();
  panel.controller.inspectSelection.mockReturnValue({ rowName: null, column: 12, residuePosition: null, symbol: null });
  panel.controller.model = { resolveColumnToResidue: () => ({ status: "mapped", value: 219 }) };
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  await act(async () => {
    panel.emit({ type: "selection.changed" });
  });
  expect(screen.getByText("Ref 219 · Col 12")).toBeInTheDocument();
});

it("shows compact numbering, auth/label copies and neighbors", async () => {
  setup(800);
  const panel = fakePanel();
  panel.controller.inspectSelection.mockReturnValue({
    rowName: "1LVM_A",
    column: 231,
    residuePosition: 219,
    symbol: "D",
  });
  panel.controller.model = { resolveColumnToResidue: () => ({ status: "mapped", value: 219 }) };
  const hub = new CoordinateHub(() => {});
  hub.describe("mol-1", (ref) =>
    ref === 219
      ? [
          {
            chain: "A",
            authSeq: 219,
            insCode: "",
            labelSeqId: 227,
            residueName: "ASP",
            neighbors: [
              { chain: "A", authSeq: 220, insCode: "", labelSeqId: 228, residueName: "LYS", distance: 3.8 },
            ],
          },
          {
            chain: "B",
            authSeq: 219,
            insCode: "",
            labelSeqId: 227,
            residueName: "ASP",
            neighbors: [],
          },
        ]
      : [],
  );
  mountMsa.mockReturnValue(panel);
  render(<MsaView filename="demo.a3m" text=">a\nAC" hub={hub} id="panel-1" />);
  await waitFor(() => expect(mountMsa).toHaveBeenCalledTimes(1));
  await act(async () => {
    panel.emit({ type: "selection.changed" });
  });
  expect(
    screen.getByText("Ref 219 · Col 231 · auth A:219/B:219 · label A:227/B:227 · D"),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(screen.getByText("PDB copies")).toBeInTheDocument();
  expect(screen.getByText(/A:220 LYS · 3.8 Å/)).toBeInTheDocument();
});

it("forwards the MSA failure reason to the hub", async () => {
  setup(800);
  const results: Array<{ id: string; status?: string; reason?: unknown }> = [];
  const hub = new CoordinateHub((id, status, reason) => results.push({ id, status, reason }));
  const panel = fakePanel();
  let context: {
    reportMapping?: (result: unknown) => void;
    subscribeMappedSelection?: (receive: (event: unknown) => void) => () => void;
  } = {};
  mountMsa.mockReturnValue(panel);
  bindReference.mockImplementationOnce((_controller: unknown, _binding: unknown, ctx: unknown) => {
    context = ctx as typeof context;
    context.subscribeMappedSelection?.(() => undefined);
    return { dispose: vi.fn() };
  });
  render(<MsaView filename="demo.a3m" text=">a
AC" hub={hub} id="panel-1" />);
  await waitFor(() => expect(bindReference).toHaveBeenCalled());
  await waitFor(() => expect(context.reportMapping).toBeTruthy());
  context.reportMapping?.({ status: "unmapped", columns: [], reasons: ["gap"] });
  expect(results.at(-1)).toEqual({
    id: "panel-1",
    status: "unmapped",
    reason: { key: "science.reason.referenceGap" },
  });
});
