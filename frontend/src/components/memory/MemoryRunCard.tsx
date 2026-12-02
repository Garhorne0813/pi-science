import { useTranslation } from "react-i18next";
import { memoryButton } from "./memory-ui";
import { formatDateTime } from "../../i18n/format";
export type MemoryRun = {
  id: string;
  kind: "dream" | "science_review";
  status: string;
  createdAt: number;
  error?: string;
  reason?: string;
  retryable?: boolean;
  results?: unknown[];
};

export function MemoryRunCard({
  run,
  busy,
  stop,
  retry,
  review,
  apply,
}: {
  run: MemoryRun;
  busy: boolean;
  stop: () => void;
  retry: () => void;
  review: () => void;
  apply: () => void;
}) {
  const { t } = useTranslation();
  return (
    <article
      data-run-id={run.id}
      className="space-y-2 rounded-card border border-faint bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-label font-medium">
          {t(run.kind === "science_review" ? "memory.scienceReview" : "memory.organize")}
        </h3>
        <time className="text-ui-caption text-muted">{formatDateTime(run.createdAt)}</time>
      </div>
      <p className="text-ui-caption text-muted">
        {t(`memory.runStatus.${run.status}`, { defaultValue: run.status })}
        {run.reason && ` · ${t(`memory.skipReason.${run.reason}`, { defaultValue: run.reason })}`}
        {run.results && ` · ${t("memory.suggestionCount", { count: run.results.length })}`}
      </p>
      {run.error && (
        <p role="alert" className="break-words text-ui-caption text-error-text">
          {run.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {["queued", "running"].includes(run.status) && (
          <button type="button" className={memoryButton} disabled={busy} onClick={stop}>
            {t("memory.stop")}
          </button>
        )}
        {run.retryable && (
          <button type="button" className={memoryButton} disabled={busy} onClick={retry}>
            {t("memory.retry")}
          </button>
        )}
        {run.kind === "dream" && !!run.results?.length && (
          <>
            <button type="button" className={memoryButton} onClick={review}>
              {t("memory.viewSuggestions")}
            </button>
            <button type="button" className={memoryButton} disabled={busy} onClick={apply}>
              {t("memory.applyLowRisk")}
            </button>
          </>
        )}
      </div>
    </article>
  );
}
