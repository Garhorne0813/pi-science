import type { MemoryRecord } from "@pi-science/contracts";
import { useTranslation } from "react-i18next";
import { MemorySources } from "./MemorySources";
import { MemoryProposalDiff } from "./MemoryProposalDiff";
import { memoryButton, memoryPrimary } from "./memory-ui";

export function MemoryReviewRecord({
  record,
  current,
  reason,
  cwd,
  projectId,
  stale,
  busy,
  onAccept,
  onEdit,
  onIgnore,
}: {
  record: MemoryRecord;
  current?: MemoryRecord;
  reason: string;
  cwd: string;
  projectId?: string;
  stale: boolean;
  busy: boolean;
  onAccept: () => void;
  onEdit: () => void;
  onIgnore: () => void;
}) {
  const { t } = useTranslation();
  return (
    <article className="space-y-3 rounded-card border border-border bg-surface-raised p-4">
      <div>
        <h2 className="break-words text-ui-body font-semibold">{record.title}</h2>
        <p className="text-ui-caption text-muted">
          {t(`memory.scopeLabel.${record.scope}`)} · {t("memory.statusLabel.pending_review")}
        </p>
      </div>
      <p className="whitespace-pre-wrap break-words text-ui-label">{record.body}</p>
      {reason && <p className="break-words text-ui-caption text-muted">{reason}</p>}
      {current && <MemoryProposalDiff current={current} candidate={record} cwd={cwd} />}
      <MemorySources sources={record.sources} cwd={cwd} projectId={projectId} />
      {stale && <p className="text-ui-caption text-error-text">{t("memory.staleProposal")}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={memoryPrimary} disabled={busy || stale} onClick={onAccept}>
          {t("memory.accept")}
        </button>
        <button
          type="button"
          className={memoryButton}
          disabled={busy || stale || record.status === "archived"}
          onClick={onEdit}
        >
          {t("memory.edit")}
        </button>
        <button type="button" className={memoryButton} disabled={busy} onClick={onIgnore}>
          {t("memory.ignore")}
        </button>
      </div>
    </article>
  );
}
