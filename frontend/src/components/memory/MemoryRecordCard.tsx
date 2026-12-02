import * as Menu from "@radix-ui/react-dropdown-menu";
import { Archive, Ellipsis, Pencil, Pin, PinOff } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { MemoryRecord } from "@pi-science/contracts";
import { MemorySources } from "./MemorySources";
import { memoryButton, memoryPrimary } from "./memory-ui";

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
    <article
      data-memory-id={record.id}
      className="space-y-3 rounded-card border border-border bg-surface-raised p-4"
    >
      <div className="flex flex-wrap items-start gap-2">
        {!archived && (
          <input
            className="mt-2"
            type="checkbox"
            checked={selected}
            onChange={onSelect}
            aria-label={t("memory.selectRecord", { title: record.title })}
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
              <button
                type="button"
                className={memoryButton}
                aria-label={pinLabel}
                title={pinLabel}
                aria-pressed={record.pinned}
                disabled={busy}
                onClick={onPin}
              >
                {record.pinned ? <PinOff size={15} className="text-accent" /> : <Pin size={15} />}
              </button>
              {!pending && (
                <button
                  type="button"
                  className={memoryButton}
                  aria-label={t("memory.edit")}
                  title={t("memory.edit")}
                  disabled={busy}
                  onClick={onEdit}
                >
                  <Pencil size={15} />
                </button>
              )}
              <button
                type="button"
                className={memoryButton}
                aria-label={t("memory.archive")}
                title={t("memory.archive")}
                disabled={busy}
                onClick={onArchive}
              >
                <Archive size={15} />
              </button>
            </>
          )}
          {record.status === "archived" && (
            <button className={memoryButton} type="button" disabled={busy} onClick={onRestore}>
              {t("memory.restore")}
            </button>
          )}
          <Menu.Root>
            <Menu.Trigger className={memoryButton} aria-label={t("common.moreActions")}>
              <Ellipsis size={16} />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content
                align="end"
                className="ui-popover z-50 min-w-36 rounded-input p-1 text-ui-label"
              >
                <Menu.Item
                  className="cursor-pointer rounded px-3 py-2 outline-none data-[highlighted]:bg-surface-hover"
                  onSelect={onHistory}
                >
                  {t("memory.history")}
                </Menu.Item>
                <Menu.Item
                  className="cursor-pointer rounded px-3 py-2 text-error-text outline-none data-[highlighted]:bg-surface-hover"
                  disabled={busy}
                  onSelect={onDelete}
                >
                  {t("memory.delete")}
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </div>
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
          <details className="text-ui-caption text-muted">
            <summary className="cursor-pointer">{t("memory.sourceReferences")}</summary>
            <MemorySources sources={record.sources} cwd={cwd} projectId={projectId} />
          </details>
        ))}
      {pending && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={memoryPrimary} disabled={busy} onClick={onApprove}>
            {t("memory.accept")}
          </button>
          <button type="button" className={memoryButton} disabled={busy} onClick={onEdit}>
            {t("memory.edit")}
          </button>
          <button type="button" className={memoryButton} disabled={busy} onClick={onReject}>
            {t("memory.ignore")}
          </button>
        </div>
      )}
    </article>
  );
}
