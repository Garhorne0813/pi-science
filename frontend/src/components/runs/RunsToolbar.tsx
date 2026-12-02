import { useEffect, useRef, useState } from "react";
import { Search, SlidersHorizontal, CalendarDays, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ExecutionRecord } from "@pi-science/contracts";
import { formatDateTime } from "../../i18n/format";
import { SettingsSelectMenu } from "../settings/SettingsSelectMenu";

export const RUN_KINDS: ExecutionRecord["kind"][] = ["tool", "kernel_cell", "job", "research_agent", "research_evaluation"];
export const RUN_STATUSES: ExecutionRecord["status"][] = ["pending", "running", "succeeded", "failed", "timed_out", "cancelled", "interrupted", "lost"];

export function localDatetime(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface Props {
  search: string; kind: string; status: string; from: string; to: string;
  onChange: (changes: Record<string, string | null>, replace?: boolean) => void;
  onClear: () => void;
}
const inputClass = "min-h-10 w-full rounded-input border border-border bg-surface px-3 text-sm text-text focus:border-accent";

export function RunsToolbar({ search, kind, status, from, to, onChange, onClear }: Props) {
  const { t } = useTranslation();
  const [searchDraft, setSearchDraft] = useState(search);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    clearTimeout(searchTimer.current);
    setSearchDraft(search);
  }, [search]);
  useEffect(() => () => clearTimeout(searchTimer.current), []);
  const editSearch = (value: string) => {
    setSearchDraft(value);
    clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => onChangeRef.current({ search: value || null }, true), 300);
  };
  const clear = () => {
    clearTimeout(searchTimer.current);
    setSearchDraft("");
    onClear();
  };
  const filters = Number(Boolean(kind)) + Number(Boolean(status));
  const active = Boolean(filters || from || to || searchDraft);
  const changeDate = (key: string, value: string) => onChange({ [key]: value ? new Date(value).toISOString() : null });
  return <div className="relative z-10 mt-4 flex flex-wrap items-center gap-2">
    <label className="relative min-w-0 flex-[1_1_220px]">
      <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
      <input aria-label={t("runs.search")} value={searchDraft} placeholder={t("runs.searchPlaceholder")} onChange={(e) => editSearch(e.target.value)} className={`${inputClass} pl-10`} />
    </label>
    <details className="relative" onKeyDown={(e) => { if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); } }}>
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-input border border-border bg-surface px-3 text-sm text-text"><CalendarDays size={16} />{t("runs.timeWindow")}{(from || to) && <span className="h-2 w-2 rounded-full bg-accent" />}</summary>
      <div className="absolute right-0 top-full mt-2 w-[min(320px,80vw)] space-y-3 rounded-card border border-border bg-surface p-4 shadow-lg">
        <p className="text-xs leading-5 text-muted">{t("runs.timeWindowHint")}</p>
        <label className="block text-sm text-text">{t("runs.from")}<input aria-label={t("runs.from")} type="datetime-local" value={localDatetime(from)} onChange={(e) => changeDate("from", e.target.value)} className={`${inputClass} mt-1`} /></label>
        <label className="block text-sm text-text">{t("runs.to")}<input aria-label={t("runs.to")} type="datetime-local" value={localDatetime(to)} onChange={(e) => changeDate("to", e.target.value)} className={`${inputClass} mt-1`} /></label>
      </div>
    </details>
    <details className="relative" onKeyDown={(e) => { if (e.key === "Escape") { e.currentTarget.open = false; e.currentTarget.querySelector("summary")?.focus(); } }}>
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-input border border-border bg-surface px-3 text-sm text-text"><SlidersHorizontal size={16} />{t("runs.filters")}{filters > 0 && <span className="rounded bg-surface-2 px-1.5 text-xs">{filters}</span>}</summary>
      <div className="absolute right-0 top-full mt-2 w-[min(260px,80vw)] space-y-3 rounded-card border border-border bg-surface-raised p-4 shadow-pop">
        <div className="text-sm text-text"><span className="mb-1 block text-ui-caption font-medium text-muted">{t("runs.kindFilter")}</span><SettingsSelectMenu variant="field" ariaLabel={t("runs.kindFilter")} value={kind || "all"} options={[{ value: "all", label: t("runs.allKinds") }, ...RUN_KINDS.map((value) => ({ value, label: t(`runs.kind.${value}`) }))]} onSelect={(next) => onChange({ kind: next === "all" ? null : next })} /></div>
        <div className="text-sm text-text"><span className="mb-1 block text-ui-caption font-medium text-muted">{t("runs.statusFilter")}</span><SettingsSelectMenu variant="field" ariaLabel={t("runs.statusFilter")} value={status || "all"} options={[{ value: "all", label: t("runs.allStatuses") }, ...RUN_STATUSES.map((value) => ({ value, label: t(`runs.status.${value}`) }))]} onSelect={(next) => onChange({ status: next === "all" ? null : next })} /></div>
      </div>
    </details>
    {active && <button type="button" onClick={clear} className="flex min-h-10 items-center gap-1.5 px-2 text-sm text-muted hover:text-text"><X size={14} />{t("runs.clearFilters")}</button>}
    {(kind || status || from || to) && <p className="basis-full text-xs text-muted" aria-live="polite">{[kind && t(`runs.kind.${kind}`), status && t(`runs.status.${status}`), from && `${t("runs.from")} ${formatDateTime(from)}`, to && `${t("runs.to")} ${formatDateTime(to)}`].filter(Boolean).join(" · ")}</p>}
  </div>;
}
