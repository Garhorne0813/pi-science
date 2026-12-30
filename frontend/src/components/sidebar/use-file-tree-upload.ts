import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, apiRequest } from "../../lib/client/api";
import { workspaceFiles } from "../../lib/workspace";
import { useFeedback } from "../feedback/feedback-context";

export function useFileTreeUpload(
  cwd: string,
  onUploaded: (directory: string, paths: string[], signal: AbortSignal) => Promise<void>,
  onComplete: () => void,
) {
  const { t } = useTranslation();
  const { toast } = useFeedback();
  const [uploadStatus, setUploadStatus] = useState("");
  const [uploading, setUploading] = useState(false);
  const uploadRef = useRef<AbortController | null>(null);
  useEffect(() => {
    setUploadStatus("");
    setUploading(false);
    return () => {
      uploadRef.current?.abort();
      uploadRef.current = null;
    };
  }, [cwd]);

  const uploadToDirectory = async (files: File[], directory: string, rejected: string[]) => {
    if (uploadRef.current) return;
    const controller = new AbortController();
    uploadRef.current = controller;
    setUploading(true);
    const failures = [...rejected];
    const succeeded: string[] = [];
    try {
      for (const [index, file] of files.entries()) {
        if (controller.signal.aborted) break;
        setUploadStatus(
          t("files.uploadProgress", { current: index + 1, total: files.length, name: file.name }),
        );
        try {
          // File.name should be a basename; never let a synthetic drop supply a path.
          if (!file.name || /[/\\]/.test(file.name) || file.name === "." || file.name === "..") {
            throw new Error(t("files.uploadInvalidName"));
          }
          const form = new FormData();
          form.append("file", file);
          await apiRequest(
            `/api/files/upload?${new URLSearchParams({ cwd, path: directory ? `${directory}/${file.name}` : file.name })}`,
            {
              method: "POST",
              body: form,
              signal: controller.signal,
              errorFallback: t("files.uploadError"),
            },
          );
          succeeded.push(file.name);
        } catch (error) {
          if (controller.signal.aborted) break;
          const reason =
            error instanceof ApiError && error.status === 409
              ? t("files.uploadConflict")
              : error instanceof ApiError && error.status === 413
                ? t("files.uploadTooLarge")
                : error instanceof Error
                  ? error.message
                  : t("files.uploadError");
          failures.push(`${file.name}: ${reason}`);
        }
      }
      // A batch refresh must not hold up the next upload or multiply queries by
      // the number of files. Invalidate even if the workspace changed mid-batch.
      if (succeeded.length) workspaceFiles.invalidate();
      if (controller.signal.aborted) return;
      if (succeeded.length) await onUploaded(directory, succeeded, controller.signal);
      if (controller.signal.aborted) return;
      const summary = t("files.uploadResult", {
        succeeded: succeeded.length,
        failed: failures.length,
      });
      const message = failures.length ? `${summary} ${failures.join("; ")}` : summary;
      setUploadStatus(message);
      toast(message, failures.length ? "error" : "success");
    } finally {
      if (uploadRef.current === controller) {
        uploadRef.current = null;
        setUploading(false);
        onComplete();
      }
    }
  };

  return { uploadStatus, uploading, uploadToDirectory };
}
