import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { scienceKind } from "@pi-science/contracts/viewers";
import type { PreviewKind } from "@/lib/artifacts";
import type { PreviewPolicy } from "@/lib/artifacts/preview-policy";
import { base64ToBytes, previewUrl, readArtifact } from "@/lib/files";
import type { FilePreviewInspector } from "../../types/thread";
import { readBytes } from "./science/data";

/** Keep Markdown rendering bounded until the user requests the full text. */
const MARKDOWN_PREVIEW_BYTES = 2 * 1024 * 1024;

export function useFilePreviewContent(
  { path, root, sha256, filename, content }: FilePreviewInspector,
  cwd: string,
  fileKind: PreviewKind,
  load: PreviewPolicy["load"],
  t: TFunction,
) {
  const needsUrl = load.includes("url");
  const needsText = load.includes("text");
  const needsBytes = load.includes("bytes");
  const [binaryText, setBinaryText] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(content ?? null);
  const [textTruncated, setTextTruncated] = useState(false);
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fullTextLoading, setFullTextLoading] = useState(false);
  const [fullTextError, setFullTextError] = useState<string | null>(null);
  const fullTextRequest = useRef<symbol | null>(null);
  const textWriteRevision = useRef(0);

  useLayoutEffect(() => {
    setFullTextLoading(false);
    setFullTextError(null);
    return () => {
      fullTextRequest.current = null;
    };
  }, [cwd, path, root, sha256]);

  useEffect(() => {
    const controller = new AbortController();
    const readRevision = textWriteRevision.current;
    setLoadError(null);
    setBinaryText(false);
    setLoading(true);
    setText(content ?? null);
    setTextTruncated(false);
    setUrl(null);
    setBytes(null);
    (async () => {
      try {
        if (needsUrl) {
          const u = previewUrl(path, root, cwd, sha256);
          if (controller.signal.aborted) return;
          setUrl(u);
          // Browser dev has no local server; html can still preview inline content.
          if (!u && fileKind !== "html") {
            setLoadError(t("filePreview.fileUnavailable"));
          }
        }
        if (needsText && content === undefined) {
          const f = await readArtifact(
            path,
            root,
            cwd,
            fileKind === "markdown" ? MARKDOWN_PREVIEW_BYTES : undefined,
            sha256,
          );
          if (controller.signal.aborted || readRevision !== textWriteRevision.current) return;
          if (f && f.encoding === "utf8") {
            setText(f.data);
            setTextTruncated(Boolean(f.truncated));
          } else if (f) {
            setBinaryText(true);
          } else {
            setLoadError(t("filePreview.fileUnavailable"));
          }
        }
        if (needsBytes && scienceKind(filename)) {
          const buffer = await readBytes(previewUrl(path, root, cwd, sha256), controller.signal);
          if (!controller.signal.aborted) setBytes(buffer);
        } else if (needsBytes) {
          const f = await readArtifact(path, root, cwd, undefined, sha256);
          if (controller.signal.aborted) return;
          if (f && f.encoding === "base64") setBytes(base64ToBytes(f.data));
          else setLoadError(t("filePreview.fileUnavailable"));
        }
      } catch (e) {
        if (!controller.signal.aborted && readRevision === textWriteRevision.current) {
          setLoadError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      controller.abort();
    };
    // `t` intentionally excluded: this effect loads a file, not a UI label; a
    // locale switch mid-load shouldn't re-trigger a network/disk read to refresh
    // an error string.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, path, content, root, sha256, filename, fileKind, needsUrl, needsText, needsBytes]);

  const loadFullText = async () => {
    if (!textTruncated || fullTextRequest.current) return;
    const request = Symbol();
    fullTextRequest.current = request;
    setFullTextLoading(true);
    setFullTextError(null);
    try {
      const file = await readArtifact(path, root, cwd, undefined, sha256);
      if (fullTextRequest.current !== request) return;
      if (file?.encoding === "utf8") {
        setText(file.data);
        setTextTruncated(false);
      } else {
        setFullTextError(
          t(file ? "filePreview.binaryTextUnsupported" : "filePreview.fileUnavailable"),
        );
      }
    } catch (cause) {
      if (fullTextRequest.current === request)
        setFullTextError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (fullTextRequest.current === request) {
        fullTextRequest.current = null;
        setFullTextLoading(false);
      }
    }
  };

  function commitText(committed: string) {
    textWriteRevision.current += 1;
    setText(committed);
  }

  return {
    binaryText,
    url,
    text,
    textTruncated,
    bytes,
    loading,
    loadError,
    fullTextLoading,
    fullTextError,
    loadFullText,
    commitText,
  };
}
