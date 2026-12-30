import type { FilePreviewInspector } from "../../types/thread";
import { ProvenancePanel } from "./ProvenancePanel";
import { ArtifactDiffPanel } from "./ArtifactDiffPanel";

export function filePreviewVersion(data: FilePreviewInspector) {
  const { sha256, version, artifactId } = data;
  return {
    version: sha256 ? (version ? `v${version}` : sha256.slice(0, 8)) : undefined,
    canCompare: Boolean(artifactId && version && version > 1),
  };
}

export function FilePreviewVersionPanel({
  mode,
  data,
  cwd,
}: {
  mode: "history" | "diff";
  data: FilePreviewInspector;
  cwd: string;
}) {
  if (mode === "history")
    return <ProvenancePanel path={data.path} language={data.language} cwd={cwd} />;
  if (!data.artifactId || !data.version) return null;
  return (
    <ArtifactDiffPanel
      cwd={cwd}
      artifactId={data.artifactId}
      toVersion={data.version}
      root={data.root}
      path={data.path}
    />
  );
}
