import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EXECUTION_ERROR_STATUSES, type ExecutionRecord, type ExecutionStatus } from "@pi-science/contracts";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon";
import {
  executionDuration,
  executionError,
  executionPreview,
  executionShortLabel,
  formatTimestamp,
} from "./run-formatters";

const errorStatuses: ReadonlySet<ExecutionStatus> = new Set(EXECUTION_ERROR_STATUSES);

function scrollToTarget(row: HTMLLIElement | null) {
  row?.scrollIntoView?.({ block: "nearest" });
}

export function ExecutionLedger({
  runs,
  expandedId,
  targetId,
  onToggle,
  renderDetails,
}: {
  runs: ExecutionRecord[];
  expandedId: string | null;
  targetId?: string;
  onToggle: (id: string) => void;
  renderDetails: (run: ExecutionRecord) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <ul aria-label={t("runs.title")} className="min-w-0 space-y-4">
      {runs.map((run) => {
        const expanded = expandedId === run.execution_id;
        const label = executionShortLabel(run);
        const tool = run.request.tool && executionPreview(run.request.tool, 60);
        const error = errorStatuses.has(run.status) && executionError(run);
        const Chevron = expanded ? ChevronDown : ChevronRight;
        return (
          <li
            key={run.execution_id}
            ref={run.execution_id === targetId ? scrollToTarget : undefined}
            className="min-w-0 rounded-card border border-border bg-surface-raised"
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggle(run.execution_id)}
              className="group flex w-full min-w-0 items-start gap-2 rounded-card p-4 text-left transition-colors aria-[expanded=false]:hover:bg-surface-hover aria-expanded:rounded-b-none aria-expanded:bg-surface-selected dark:aria-expanded:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
            >
              <span className="mt-0.5 shrink-0">
                <ExecutionStatusIcon status={run.status} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-ui-body font-semibold text-text">{label}</span>
                <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-ui-caption tabular-nums text-muted">
                  <span>{t(`runs.status.${run.status}`)}</span>
                  <span className="min-w-0 break-words">
                    {tool && tool !== label ? tool : t(`runs.kind.${run.kind}`)}
                  </span>
                  <time dateTime={run.created_at}>{formatTimestamp(run.created_at)}</time>
                  <span>{executionDuration(run)}</span>
                </span>
                {error && (!expanded || !run.result.error) && (
                  <span className="mt-1 block break-words text-ui-caption text-error-text">
                    {executionPreview(error)}
                  </span>
                )}
              </span>
              <Chevron
                size={16}
                aria-hidden="true"
                className="mt-0.5 shrink-0 text-muted group-hover:text-text"
              />
            </button>
            {expanded && renderDetails(run)}
          </li>
        );
      })}
    </ul>
  );
}
