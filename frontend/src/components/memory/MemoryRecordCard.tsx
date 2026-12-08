import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Archive, Ellipsis, Pencil, Pin, PinOff } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { MemoryRecord } from "@pi-science/contracts";
import { cn } from "../../lib/ui";
import { MemorySources } from "./MemorySources";
import { Button } from "../ui/controls";
import { IconButton } from "../ui/Icon";

export function MemoryRecordCard({
  record,
  cwd,
  projectId,
  busy,
  selected,
  onSelect,
  onEdit,
  onPin,
  onArchive,
  onRestore,
  onDelete,
  onHistory,
  onApprove,
  onReject,
}: {
  record: MemoryRecord;
  cwd: string;
  projectId?: string;
  busy: boolean;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onPin: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onHistory: () => void;
  onApprove: () => void;
  onReject: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const pending = ["pending_review", "needs_review"].includes(record.status);
  const archived = ["archived", "rejected", "superseded"].includes(record.status);
  const long = record.body.length > 360 || record.body.split("\n").length > 5;
  const truncated = !pending && !expanded && long;
  const status = archived ? "archived" : pending ? "pending_review" : "active";
  const pinLabel = t(record.pinned ? "memory.unpin" : "memory.pin");
  return (
    <article data-memory-id={record.id}>
      <div
        className={cn(
          "flex flex-wrap items-start gap-2 px-4 pt-4",
          expanded && "bg-surface-selected pb-4",
        )}
      >
        {!archived && (
          <CheckboxInput
            className="mt-2"
            size="sm"
            label={t("memory.selectRecord", { title: record.title })}
            isLabelHidden
            value={selected}
            onChange={onSelect}
          />
        )}
        <div className="min-w-40 flex-1">
          <h2 className="break-words text-ui-body font-semibold">{record.title}</h2>
          <p className="text-ui-caption text-muted">
            {t(`memory.scopeLabel.${record.scope}`)} · {t(`memory.statusLabel.${status}`)}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1">
          {!archived && (
            <>
              <IconButton
                icon={record.pinned ? PinOff : Pin}
                label={pinLabel}
                className="aria-pressed:text-accent"
                aria-pressed={record.pinned}
                disabled={busy}
                onClick={onPin}
              />
              {!pending && (
                <IconButton icon={Pencil} label={t("memory.edit")} disabled={busy} onClick={onEdit} />
              )}
              <IconButton icon={Archive} label={t("memory.archive")} disabled={busy} onClick={onArchive} />
            </>
          )}
          {record.status === "archived" && (
            <Button disabled={busy} onClick={onRestore}>
              {t("memory.restore")}
            </Button>
          )}
          <DropdownMenu
            placement="below"
            alignment="end"
            menuWidth={160}
            renderTrigger={(triggerProps) => (
              <IconButton {...triggerProps} icon={Ellipsis} label={t("common.moreActions")} />
            )}
          >
            <DropdownMenuItem label={t("memory.history")} onClick={onHistory} />
            <DropdownMenuItem label={t("memory.delete")} variant="destructive" isDisabled={busy} onClick={onDelete} />
          </DropdownMenu>
        </div>
      </div>
      <div
        className={cn(
          "space-y-3 px-4 pb-4",
          expanded ? "border-t border-faint bg-surface-2 pt-4" : "pt-3",
        )}
      >
        {archived ? (
          <p className="whitespace-pre-wrap break-words text-ui-label">
            {truncated ? record.body.slice(0, 360) + "…" : record.body}
          </p>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={onEdit}
            className="block w-full whitespace-pre-wrap break-words text-left text-ui-label"
          >
            {truncated ? record.body.slice(0, 360) + "…" : record.body}
          </button>
        )}
        {!pending && long && (
          <button
            type="button"
            className="text-ui-caption text-link"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? "memory.showLess" : "memory.showMore")}
          </button>
        )}
        {record.sources.length > 0 &&
          (pending ? (
            <MemorySources sources={record.sources} cwd={cwd} projectId={projectId} />
          ) : (
            <details className="group text-ui-caption text-muted open:rounded-input open:bg-surface-2">
              <summary className="cursor-pointer group-open:rounded-t-input group-open:bg-surface-selected group-open:px-3 group-open:py-2">
                {t("memory.sourceReferences")}
              </summary>
              <div className="p-3">
                <MemorySources sources={record.sources} cwd={cwd} projectId={projectId} />
              </div>
            </details>
          ))}
        {pending && (
          <div className="flex flex-wrap gap-2">
            <Button primary disabled={busy} onClick={onApprove}>
              {t("memory.accept")}
            </Button>
            <Button disabled={busy} onClick={onEdit}>
              {t("memory.edit")}
            </Button>
            <Button disabled={busy} onClick={onReject}>
              {t("memory.ignore")}
            </Button>
          </div>
        )}
      </div>
    </article>
  );
}
