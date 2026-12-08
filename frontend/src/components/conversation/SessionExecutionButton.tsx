import { useQuery } from "@tanstack/react-query";
import { Activity } from "lucide-react";
import { useTranslation } from "react-i18next";
import { runsPageQuery } from "../../lib/runs";
import { cn } from "../../lib/ui";
import { Icon } from "../ui/Icon";

export function SessionExecutionButton({
  cwd,
  sessionId,
  onOpen,
}: {
  cwd: string;
  sessionId?: string;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  // No execution subscription here: the conversation stream this page already
  // holds invalidates the runs key on every execution boundary, so the REST
  // interval below is a backstop for executions that stream never observes
  // (notebook, compute and research surfaces), not the update path.
  const { data } = useQuery({
    ...runsPageQuery(cwd, { session_id: sessionId ?? "", limit: 1 }),
    enabled: Boolean(sessionId),
  });

  if (!sessionId) return null;
  const running = data?.activeCount ?? 0;
  const failed = data?.errorCount ?? 0;
  const total = data?.total ?? 0;
  const label =
    running > 0 && failed > 0
      ? t("runs.sessionRunningFailed", { running, count: failed })
      : running > 0
        ? t("runs.sessionActive", { count: running })
        : failed > 0
          ? t("runs.sessionFailed", { count: failed })
          : t("runs.sessionButton", { count: total });

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onOpen}
      className="preview-touch-control inline-flex h-tool shrink-0 items-center justify-center gap-1 rounded-input px-2 text-[11px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-text"
    >
      <span className="relative">
        <Icon icon={Activity} size="sm" />
        {(running > 0 || failed > 0) && (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full ring-2 ring-bg",
              running > 0 ? "animate-pulse bg-accent" : "bg-error",
            )}
          />
        )}
      </span>
      {total > 0 && <span className="tabular-nums">{running || total}</span>}
    </button>
  );
}
