import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { INSPECTOR_LAYOUT_CHANGE_EVENT } from "@/lib/ui/inspector-layout";
import { MoleculeView } from "./MoleculeView";

const viewerMocks = vi.hoisted(() => ({
  create: vi.fn(),
  load: vi.fn(),
  applyStylePreset: vi.fn(),
  resize: vi.fn(),
  fitToViewport: vi.fn(),
  dispose: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock("@/lib/viewers/molstar", () => ({
  createMolstarViewer: viewerMocks.create,
}));

describe("MoleculeView", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    viewerMocks.load.mockResolvedValue({ atomCount: 42, hasSequence: true, format: "pdb" });
    viewerMocks.applyStylePreset.mockResolvedValue(undefined);
    viewerMocks.subscribe.mockReturnValue({ unsubscribe: viewerMocks.unsubscribe });
    viewerMocks.create.mockImplementation(async (target: HTMLElement) => {
      // Mol* creates the WebGL canvas inside the host element it is given.
      target.append(document.createElement("canvas"));
      return {
        viewer: { plugin: { behaviors: { interaction: { click: { subscribe: viewerMocks.subscribe } } } } },
        load: viewerMocks.load,
        applyStylePreset: viewerMocks.applyStylePreset,
        resize: viewerMocks.resize,
        fitToViewport: viewerMocks.fitToViewport,
        dispose: viewerMocks.dispose,
      };
    });
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("loads the structure through Mol* and reports the parsed atom count", async () => {
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);

    await waitFor(() => expect(viewerMocks.load).toHaveBeenCalledWith("protein.pdb", "ATOM"));
    expect(await screen.findByText("42 atoms")).toBeInTheDocument();
    expect(screen.getByText("Mol*")).toBeInTheDocument();
  });

  it("labels only the Mol* canvas as an image and reports its busy state", async () => {
    let resolveLoad!: (value: { atomCount: number; hasSequence: boolean; format: string }) => void;
    viewerMocks.load.mockReturnValue(new Promise((resolve) => { resolveLoad = resolve; }));
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);

    const canvas = await screen.findByRole("img", { name: "3D molecule viewer" });
    expect(canvas.tagName).toBe("CANVAS");
    expect(canvas.parentElement).not.toHaveAttribute("role");
    expect(canvas).toHaveAttribute("aria-busy", "true");

    await act(async () => { resolveLoad({ atomCount: 42, hasSequence: true, format: "pdb" }); });
    await waitFor(() => expect(canvas).toHaveAttribute("aria-busy", "false"));
  });

  it("disposes the viewer when the preview unmounts", async () => {
    const { unmount } = render(<MoleculeView filename="protein.pdb" text="ATOM" />);
    await waitFor(() => expect(viewerMocks.create).toHaveBeenCalledOnce());

    unmount();

    expect(viewerMocks.dispose).toHaveBeenCalledOnce();
  });

  it("reports an unverified link when no reference mapping is supplied", async () => {
    const report = vi.fn();
    const { unmount } = render(
      <MoleculeView
        filename="protein.pdb"
        text="ATOM"
        hub={{ report, recordPick: vi.fn(), pickedResidue: vi.fn() } as never}
        id="panel-1"
      />,
    );
    await screen.findByText("42 atoms");
    await waitFor(() =>
      expect(report).toHaveBeenCalledWith("panel-1", "unverified", {
        key: "science.reason.noMapping",
      }),
    );
    expect(viewerMocks.subscribe).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Failed to load structure/)).not.toBeInTheDocument();
    report.mockClear();
    unmount();
    expect(viewerMocks.unsubscribe).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith("panel-1", undefined);
  });

  it("offers common styles without requiring the Mol* side panel", async () => {
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);
    await screen.findByText("42 atoms");

    const cartoon = screen.getByRole("button", { name: "Cartoon" });
    fireEvent.click(cartoon);

    await waitFor(() => expect(viewerMocks.applyStylePreset).toHaveBeenCalledWith("cartoon"));
    expect(cartoon).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("toolbar", { name: "Molecule styles" })).toBeInTheDocument();
  });

  it("resizes without resetting the camera after the inspector is expanded", async () => {
    let notifyResize!: ResizeObserverCallback;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { notifyResize = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);
    await screen.findByText("42 atoms");

    notifyResize([{ contentRect: { width: 420, height: 500 } } as ResizeObserverEntry], {} as ResizeObserver);
    expect(viewerMocks.fitToViewport).not.toHaveBeenCalled();
    notifyResize([{ contentRect: { width: 1_000, height: 800 } } as ResizeObserverEntry], {} as ResizeObserver);

    expect(viewerMocks.resize).toHaveBeenCalled();
    expect(viewerMocks.fitToViewport).not.toHaveBeenCalled();
  });

  it("preserves the camera when a layout button signals a change", async () => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);
    await screen.findByText("42 atoms");

    window.dispatchEvent(new Event(INSPECTOR_LAYOUT_CHANGE_EVENT));

    expect(viewerMocks.resize).toHaveBeenCalled();
    expect(viewerMocks.fitToViewport).not.toHaveBeenCalled();
  });

  it("shows the existing error boundary when Mol* rejects the file", async () => {
    viewerMocks.load.mockRejectedValueOnce(new Error("invalid structure"));
    render(<MoleculeView filename="broken.pdb" text="invalid" />);

    expect(await screen.findByText(/Failed to load structure/)).toBeInTheDocument();
  });

  it("distinguishes viewer initialization failures from invalid structures", async () => {
    viewerMocks.create.mockRejectedValueOnce(new Error("viewer init failed"));
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);

    expect(await screen.findByText(/Failed to start the molecular viewer/)).toBeInTheDocument();
    expect(viewerMocks.load).not.toHaveBeenCalled();
  });

  it("ends a stalled render and lets the user retry", async () => {
    vi.useFakeTimers();
    viewerMocks.load.mockImplementationOnce(() => new Promise(() => undefined));
    render(<MoleculeView filename="protein.pdb" text="ATOM" />);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(45_000); });
    expect(screen.getByText("Failed to start the molecular viewer — refresh the page or restart the development server")).toBeInTheDocument();
    expect(viewerMocks.dispose).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByText("42 atoms")).toBeInTheDocument();
  });
});
