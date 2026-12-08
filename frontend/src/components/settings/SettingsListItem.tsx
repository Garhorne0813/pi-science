import { useId, type ReactNode } from "react";
import { AlertTriangle, ChevronRight, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SettingsToggle } from "./SettingsToggle";

export function SettingsListItem({
  name, icon: Icon, switchLabel, expanded, checked, disabled, pending,
  issue, summary, expandDisabled, onExpand, onToggle, children,
}: {
  name: string;
  icon: LucideIcon;
  switchLabel: string;
  expanded: boolean;
  checked: boolean;
  disabled: boolean;
  pending: boolean;
  issue?: string;
  summary?: ReactNode;
  expandDisabled?: boolean;
  onExpand: () => void;
  onToggle: (enabled: boolean) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const detailsId = useId();
  const issueId = `${detailsId}-issue`;
  const summaryId = `${detailsId}-summary`;
  return (
    <li className="min-w-0">
      <div className="flex min-w-0 items-center gap-2 px-3 hover:bg-surface-2/30 sm:px-4">
        <button
          type="button"
          disabled={expandDisabled}
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-describedby={[summary && summaryId, issue && issueId].filter(Boolean).join(" ") || undefined}
          aria-label={t(expanded ? "settings.hideItemDetails" : "settings.showItemDetails", { name })}
          onClick={onExpand}
          className="flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-input py-2.5 text-left focus-visible:outline-2 focus-visible:outline-accent"
        >
          <ChevronRight aria-hidden="true" size={14} className={`mt-1 shrink-0 text-muted transition-transform ${expanded ? "rotate-90" : ""}`} />
          <Icon aria-hidden="true" size={16} className="mt-0.5 shrink-0 text-muted" />
          <span className="min-w-0">
            <span className="block text-ui-body font-medium text-text [overflow-wrap:anywhere]">{name}</span>
            {summary && <span id={summaryId} className="flex flex-wrap gap-x-2 text-[12px] leading-4 text-muted [overflow-wrap:anywhere]">{summary}</span>}
            {issue && (
              <span id={issueId} className="mt-0.5 flex items-start gap-1 text-ui-caption text-error-text">
                <AlertTriangle aria-hidden="true" size={13} className="mt-0.5 shrink-0" />
                {issue}
              </span>
            )}
          </span>
        </button>
        <div className="shrink-0">
          <SettingsToggle label={switchLabel} checked={checked} disabled={disabled} pending={pending} onChange={onToggle} />
        </div>
      </div>
      <div id={detailsId} hidden={!expanded} className="px-3 pb-3 sm:px-4">
        {expanded && children}
      </div>
    </li>
  );
}
