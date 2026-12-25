import { Color } from "molstar/lib/mol-util/color";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import type { Camera } from "molstar/lib/mol-canvas3d/camera";
import { linkStructure, observeLocalStructurePick } from "./science/structure";
import { checkDensity, readBytes, SizeLimit } from "./science/data";
import { LeaseContext } from "./science/WebGLSlot";
import type { ViewerProps } from "./science/ViewerHost";
import { ViewerStatusBar } from "./PreviewFrame";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { Atom } from "lucide-react";
import { useTranslation } from "react-i18next";
import { moleculeFormatFor } from "@/lib/viewers/molecule";
import { INSPECTOR_LAYOUT_CHANGE_EVENT } from "@/lib/ui/inspector-layout";
import {
  createMolstarViewer,
  type MolecularSummary,
  type MoleculeStylePreset,
  type MolstarViewerHandle,
} from "@/lib/viewers/molstar";

const STYLE_PRESETS: Array<{ id: MoleculeStylePreset; labelKey: string }> = [
  { id: "auto", labelKey: "molecule.style.auto" },
  { id: "cartoon", labelKey: "molecule.style.cartoon" },
  { id: "ball-and-stick", labelKey: "molecule.style.ballAndStick" },
  { id: "spacefill", labelKey: "molecule.style.spacefill" },
  { id: "surface", labelKey: "molecule.style.surface" },
];
const RENDER_TIMEOUT_MS = 45_000;

/** Mol* renders its plugin UI (buttons, viewport controls) into the host and
 *  creates the WebGL canvas itself. Only the canvas is the image; marking the
 *  host would make the whole interactive subtree presentational. */
function markCanvas(canvas: Element, label: string, busy: boolean): void {
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", label);
  canvas.setAttribute("aria-busy", String(busy));
}

/**
 * Local-first Mol* structure viewer. Embedded Mol* controls expose structure
 * representations, coloring, selections, measurements, screenshots, settings
 * and the sequence panel without sending the loaded file to a remote service.
 */
export function MoleculeView({
  filename,
  text,
  hub,
  id,
  mappingUrl,
  densityUrl,
  cameraKey,
  observe,
}: ViewerProps & { text: string }) {
  const lease = useContext(LeaseContext);
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<MolstarViewerHandle | null>(null);
  const generationRef = useRef(0);
  const linkRef = useRef<{ config: unknown[]; controller: AbortController } | null>(null);
  const [summary, setSummary] = useState<MolecularSummary | null>(null);
  const [rendering, setRendering] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [stylePreset, setStylePreset] = useState<MoleculeStylePreset>("auto");
  const [styleBusy, setStyleBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const format = moleculeFormatFor(filename, text);

  const startLink = useEffectEvent((handle: MolstarViewerHandle) => {
    const config = [hub, id, mappingUrl, text, observe];
    const active = linkRef.current;
    if (active && active.config.every((value, index) => value === config[index])) return;
    active?.controller.abort();
    linkRef.current = null;
    if (!hub || !id) return;
    const controller = new AbortController();
    linkRef.current = { config, controller };
    if (!mappingUrl) {
      hub.report(id, "unverified", { key: "science.reason.noMapping" });
      observeLocalStructurePick(handle, hub, id, controller.signal);
      return;
    }
    hub.report(id, "verifying");
    void linkStructure(handle, hub, id, mappingUrl, text, controller.signal, observe).catch(() => {
      if (!controller.signal.aborted) {
        hub.report(id, "stale", { key: "science.reason.mappingMismatch" });
        observeLocalStructurePick(handle, hub, id, controller.signal);
      }
    });
  });
  const stopLink = useEffectEvent(() => {
    linkRef.current?.controller.abort();
    linkRef.current = null;
    if (hub && id) hub.report(id, undefined);
  });

  useEffect(() => {
    if (!hub || !id) return;
    if (!mappingUrl) {
      hub.report(id, "unverified", { key: "science.reason.noMapping" });
      return;
    }
    hub.report(id, "verifying");
  }, [hub, id, mappingUrl]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !format) return;
    const generation = ++generationRef.current;
    const abort = new AbortController();
    let disposed = false;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      if (disposed || generation !== generationRef.current) return;
      timedOut = true;
      abort.abort();
      viewerRef.current?.dispose();
      viewerRef.current = null;
      setError(t("molecule.viewerFailed"));
      setRendering(false);
    }, RENDER_TIMEOUT_MS);
    setRendering(true);
    setError(null);
    setSummary(null);
    setStylePreset("auto");
    setStyleBusy(false);

    void (async () => {
      let handle: Awaited<ReturnType<typeof createMolstarViewer>>;
      try {
        handle = await createMolstarViewer(container);
      } catch (cause) {
        console.error("Failed to initialize Mol* viewer", cause);
        if (!disposed && !timedOut && generation === generationRef.current)
          setError(t("molecule.viewerFailed"));
        if (!disposed && !timedOut && generation === generationRef.current) setRendering(false);
        window.clearTimeout(timeout);
        return;
      }

      try {
        if (disposed || timedOut || generation !== generationRef.current) {
          handle.dispose();
          return;
        }
        viewerRef.current = handle;
        const canvas = container.querySelector("canvas");
        if (canvas) markCanvas(canvas, t("molecule.viewerLabel"), true);
        const next = await handle.load(filename, text);
        if (disposed || timedOut || generation !== generationRef.current) return;
        if (densityUrl) {
          const raw = await readBytes(densityUrl, abort.signal, "density", observe);
          abort.signal.throwIfAborted();
          checkDensity(raw);
          const blob = URL.createObjectURL(new Blob([raw]));
          try {
            await handle.viewer.loadVolumeFromUrl({ url: blob, format: "ccp4", isBinary: true }, [
              { type: "relative", value: 1.5, color: Color(0x3362b2) },
            ]);
          } finally {
            URL.revokeObjectURL(blob);
          }
          if (disposed || timedOut || generation !== generationRef.current) return;
        }
        if (lease) {
          if (lease.preset && lease.preset !== "auto") {
            await handle.applyStylePreset(lease.preset);
            if (disposed || timedOut || generation !== generationRef.current) return;
            setStylePreset(lease.preset);
          }
          lease.handle = handle;
          if (lease.camera) handle.viewer.plugin.canvas3d?.camera.setState(lease.camera, 0);
        }
        if (cameraKey) {
          try {
            const camera = JSON.parse(localStorage.getItem(cameraKey) ?? "null") as Camera.Snapshot | null;
            if (camera && Array.isArray(camera.position) && Array.isArray(camera.target) &&
                Array.isArray(camera.up) && [...camera.position, ...camera.target, ...camera.up].every(Number.isFinite))
              handle.viewer.plugin.canvas3d?.camera.setState(camera, 0);
          } catch { /* Invalid or inaccessible local view state is optional. */ }
        }
        setSummary(next);
        startLink(handle);
      } catch (cause) {
        console.error("Failed to load molecular structure", cause);
        if (!disposed && !timedOut && generation === generationRef.current)
          setError(t(cause instanceof SizeLimit ? "science.large" : "molecule.loadFailed"));
      } finally {
        window.clearTimeout(timeout);
        if (!disposed && !timedOut && generation === generationRef.current) setRendering(false);
      }
    })();

    const rememberCamera = () => {
      const handle = viewerRef.current;
      if (!handle || !cameraKey) return;
      try {
        const camera = handle.viewer.plugin.canvas3d?.camera.getSnapshot();
        if (camera) localStorage.setItem(cameraKey, JSON.stringify(camera));
      } catch { /* optional local camera state */ }
    };
    window.addEventListener("pagehide", rememberCamera);
    return () => {
      window.removeEventListener("pagehide", rememberCamera);
      rememberCamera();
      window.clearTimeout(timeout);
      disposed = true;
      abort.abort();
      generationRef.current += 1;
      const handle = viewerRef.current;
      viewerRef.current = null;
      stopLink();
      if (lease) lease.handle = undefined;
      handle?.dispose();
    };
  }, [filename, text, format, t, retry, lease, densityUrl, observe, cameraKey]);

  useEffect(() => {
    const handle = viewerRef.current;
    if (handle && summary) startLink(handle);
  }, [summary, hub, id, mappingUrl, text, observe]);

  useEffect(() => () => stopLink(), []);

  // The canvas is created asynchronously by Mol*; re-label it whenever the
  // viewer is rebuilt or the render state changes.
  useEffect(() => {
    const canvas = containerRef.current?.querySelector("canvas");
    if (!canvas) return;
    markCanvas(canvas, t("molecule.viewerLabel"), rendering);
  }, [rendering, summary, retry, t]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    let resizeFrame: number | null = null;
    const scheduleResize = () => {
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        // Resizing the viewport must preserve the camera and selections.
        viewerRef.current?.resize();
      });
    };
    const observer = new ResizeObserver(scheduleResize);
    const handleInspectorLayoutChange = scheduleResize;
    observer.observe(container);
    window.addEventListener(INSPECTOR_LAYOUT_CHANGE_EVENT, handleInspectorLayoutChange);
    return () => {
      observer.disconnect();
      window.removeEventListener(INSPECTOR_LAYOUT_CHANGE_EVENT, handleInspectorLayoutChange);
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
    };
  }, []);

  const changeStyle = async (preset: MoleculeStylePreset) => {
    const handle = viewerRef.current;
    if (!handle || rendering || styleBusy) return;
    setStyleBusy(true);
    setError(null);
    try {
      await handle.applyStylePreset(preset);
      if (lease) lease.preset = preset;
      setStylePreset(preset);
    } catch {
      setError(t("molecule.viewerFailed"));
    } finally {
      setStyleBusy(false);
    }
  };

  if (!format) return <div className="p-4 text-sm text-muted">{t("molecule.loadFailed")}</div>;

  return (
    <div
      className="flex h-full min-h-[420px] w-full flex-col overflow-hidden bg-surface"
      data-molecule-viewer="true"
    >
      <div className="preview-toolbar" role="toolbar" aria-label={t("molecule.styleToolbar")}>
        {STYLE_PRESETS.map(({ id, labelKey }) => (
          <ToggleButton
            key={id}
            size="sm"
            label={t(labelKey)}
            isPressed={stylePreset === id}
            isDisabled={rendering || styleBusy || !summary}
            onPressedChange={() => void changeStyle(id)}
          />
        ))}
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={containerRef} className="absolute inset-0" />
        {(rendering || error) && (
          <div
            className={`ui-popover absolute bottom-3 left-3 z-10 max-w-[70%] rounded-input bg-surface/95 px-3 py-1.5 text-xs text-muted backdrop-blur ${error && !rendering ? "pointer-events-auto" : "pointer-events-none"}`}
          >
            {rendering ? (
              t("molecule.rendering")
            ) : (
              <>
                {error}{" "}
                <AstryxButton
                  size="sm"
                  variant="secondary"
                  label={t("molecule.retry")}
                  className="ml-2"
                  onClick={() => setRetry((value) => value + 1)}
                />
              </>
            )}
          </div>
        )}
      </div>
      <ViewerStatusBar>
        <span className="inline-flex items-center gap-1 font-medium text-text">
          <Atom size={12} /> Mol*
        </span>
        <span className="ml-2">{(summary?.format ?? format).toUpperCase()}</span>
        {summary && (
          <span className="ml-2">{t("molecule.atomCount", { count: summary.atomCount })}</span>
        )}
      </ViewerStatusBar>
    </div>
  );
}
