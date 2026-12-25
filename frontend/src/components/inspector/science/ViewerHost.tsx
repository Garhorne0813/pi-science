import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { inputKind, viewerInput, type ScienceKind } from "@pi-science/contracts/viewers";
import type { CoordinateHub } from "./hub";
import { ErrorBoundary } from "../../ErrorBoundary";
import { suppliedTooLarge, readBytes, SizeLimit, type Observe } from "./data";
import { WebGLSlot } from "./WebGLSlot";
export interface ViewerProps {
  filename: string;
  url?: string;
  bytes?: ArrayBuffer | null;
  text?: string | null;
  hub?: CoordinateHub;
  id?: string;
  observe?: Observe;
  anchorSha256?: string;
  column?: string;
  densityUrl?: string;
  mappingUrl?: string;
  cameraKey?: string;
}
type Loaded = ViewerProps & { text: string; bytes: ArrayBuffer };
const registry: Record<ScienceKind, { View: ComponentType<Loaded>; webgl?: boolean }> = {
  msa: { View: lazy(() => import("./MsaView").then((m) => ({ default: m.MsaView }))) },
  molecule: {
    View: lazy(() => import("../MoleculeView").then((m) => ({ default: m.MoleculeView }))),
    webgl: true,
  },
  table: { View: lazy(() => import("../TableView").then((m) => ({ default: m.TableView }))) },
  mesh: {
    View: lazy(() => import("../MeshView").then((m) => ({ default: m.MeshView }))),
    webgl: true,
  },
  fits: { View: lazy(() => import("../FitsView").then((m) => ({ default: m.FitsView }))) },
  dos: { View: lazy(() => import("../DosView").then((m) => ({ default: m.DosView }))) },
  bands: { View: lazy(() => import("../BandView").then((m) => ({ default: m.BandView }))) },
  qcode: { View: lazy(() => import("../QCodeView").then((m) => ({ default: m.QCodeView }))) },
  anomaly: {
    View: lazy(() => import("../AnomalyMapView").then((m) => ({ default: m.AnomalyMapView }))),
  },
  phase: { View: lazy(() => import("../PhaseView").then((m) => ({ default: m.PhaseView }))) },
  genome: { View: lazy(() => import("../GenomeView").then((m) => ({ default: m.GenomeView }))) },
};
export function ViewerHost({ kind, ...props }: ViewerProps & { kind: ScienceKind }) {
  const load = viewerInput[kind];
  const { View, webgl } = registry[kind];
  const { t } = useTranslation();
  const { url, observe } = props;
  const provided = load === "bytes" ? props.bytes : props.text;
  const supplied = provided != null;
  const [data, setData] = useState<{
    url: string;
    bytes?: ArrayBuffer;
    text?: string;
    failed?: boolean;
    large?: boolean;
  }>();
  useEffect(() => {
    if (supplied || !url || load === "url") return;
    const c = new AbortController();
    void readBytes(url, c.signal, load, observe)
      .then((bytes) => {
        if (!c.signal.aborted)
          setData(
            load === "text"
              ? {
                  url,
                  text: new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes),
                }
              : { url, bytes },
          );
      })
      .catch((error) => {
        if (!c.signal.aborted) setData({ url, failed: true, large: error instanceof SizeLimit });
      });
    return () => c.abort();
  }, [url, load, supplied, observe]);
  const current = data?.url === url ? data : undefined;
  const text = props.text ?? current?.text;
  const bytes = props.bytes ?? current?.bytes;
  const loading = <div className="p-3 text-xs text-muted">{t("filePreview.loading")}</div>;
  if (suppliedTooLarge(provided, inputKind(kind)))
    return <div role="alert">{t("science.large")}</div>;
  if (!supplied && current?.failed)
    return <div role="alert">{t(current.large ? "science.large" : "science.failed")}</div>;
  if ((load === "bytes" && !bytes) || (load === "text" && text == null)) return loading;
  const view = <View {...props} text={text!} bytes={bytes!} />;
  return (
    <ErrorBoundary>
      <Suspense fallback={loading}>{webgl ? <WebGLSlot>{view}</WebGLSlot> : view}</Suspense>
    </ErrorBoundary>
  );
}
