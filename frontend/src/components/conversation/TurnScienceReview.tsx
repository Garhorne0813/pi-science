import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { queryClient } from "../../lib/client/query-client";
import { readScienceReview, requestScienceReview } from "../../lib/client/rest";

type Props = { cwd: string; sessionId: string } & (
  | { turnId: string; messageId?: never }
  | { messageId: string; turnId?: never }
);

export function TurnScienceReview({ cwd, sessionId, turnId, messageId }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const key = ["turn-science-review", cwd, sessionId, turnId ?? null, messageId ?? null] as const;
  const reviewQuery = useQuery({
    queryKey: key,
    enabled: open,
    queryFn: ({ signal }) => readScienceReview("", sessionId, cwd, { turnId, messageId }, signal),
    refetchInterval: (query) => ["queued", "running"].includes(query.state.data?.review?.status ?? "") ? 2_000 : false,
  }, queryClient);
  const start = useMutation({
    mutationFn: async () => {
      await queryClient.cancelQueries({ queryKey: key });
      return requestScienceReview("", sessionId, cwd, "manual", turnId, messageId);
    },
    onSuccess: (review) => queryClient.setQueryData(key, { review }),
  }, queryClient);
  const review = reviewQuery.data?.review;

  return <details className="mt-2 min-w-0 text-ui-caption text-muted" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="w-fit cursor-pointer rounded-small px-1 py-1 font-medium hover:bg-surface-2 hover:text-text">{t("scienceReview.title")}</summary>
    {open && <div className="turn-resource-panel mt-1 space-y-2 break-words">
      {reviewQuery.isPending && <p role="status">{t("scienceReview.loading")}</p>}
      {reviewQuery.isError && <button type="button" className="text-accent hover:underline" onClick={() => void reviewQuery.refetch()}>{t("scienceReview.reload")}</button>}
      {reviewQuery.isSuccess && !review && <button type="button" className="rounded-small border border-border px-2 py-1 text-accent disabled:opacity-50" disabled={start.isPending}
        onClick={() => start.mutate()}>{t(start.isPending ? "scienceReview.starting" : "scienceReview.start")}</button>}
      {start.isError && <p role="alert" className="text-error-text">{t("scienceReview.startError")}</p>}
      {review && <p role="status">{t(`memory.runStatus.${review.status}`, { defaultValue: review.status })}
        {review.reason && ` · ${t(`memory.skipReason.${review.reason}`, { defaultValue: review.reason })}`}
      </p>}
      {review?.status === "completed" && <p>{t(review.findings.length ? "scienceReview.scope" : "scienceReview.noFindings")}</p>}
      {!!review?.findings.length && <ul className="space-y-2">
        {review.findings.map((finding) => <li key={finding.id}>
          <p className="font-medium text-text">{finding.title}</p>
          <p className="whitespace-pre-wrap">{finding.body}</p>
        </li>)}
      </ul>}
      {!!review?.executionIds.length && <details>
        <summary className="w-fit cursor-pointer font-medium">{t("scienceReview.executions", { count: review.executionIds.length })}</summary>
        <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
          {review.executionIds.map((id, index) => <li key={id}>
            <a className="text-accent hover:underline" href={`/workspace/${encodeURIComponent(cwd)}/runs?execution=${encodeURIComponent(id)}`}>{t("scienceReview.execution", { number: index + 1 })}</a>
          </li>)}
        </ul>
      </details>}
    </div>}
  </details>;
}
