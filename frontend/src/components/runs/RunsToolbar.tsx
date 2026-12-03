import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@astryxdesign/core/Button";
import { DateTimeInput, type ISODateTimeString } from "@astryxdesign/core/DateTimeInput";
import { Popover } from "@astryxdesign/core/Popover";
import { Search, SlidersHorizontal, CalendarDays, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ExecutionRecord } from "@pi-science/contracts";
import { formatDateTime } from "../../i18n/format";
import { SettingsSelectMenu } from "../settings/SettingsSelectMenu";
import { holdPopoverInvoker } from "../ui/popover-press";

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

const TIME_PRESETS = [
  { key: "runs.preset1h", hours: 1 },
  { key: "runs.preset24h", hours: 24 },
  { key: "runs.preset7d", hours: 24 * 7 },
] as const;

function ToolbarPopover({
  label,
  triggerContent,
  isOpen,
  onOpenChange,
  width,
  children,
}: {
  label: string;
  triggerContent: ReactNode;
  isOpen: boolean;
  onOpenChange: (next: boolean) => void;
  width?: number | string;
  children: ReactNode;
}) {
  const openedByPointerDownRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      openedByPointerDownRef.current = false;
      cleanupRef.current?.();
      cleanupRef.current = null;
    }
  };

  return (
    <Popover
      label={label}
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      placement="below"
      alignment="end"
      width={width}
      padding={0}
      hasAutoFocus
      hasCloseButton={false}
      className="z-[120] border-0 bg-transparent shadow-none"
      content={isOpen ? children : null}
    >
      {(triggerProps) => (
        <button
          ref={triggerProps.ref}
          type="button"
          aria-haspopup={triggerProps["aria-haspopup"]}
          aria-expanded={triggerProps["aria-expanded"]}
          aria-controls={triggerProps["aria-controls"]}
          onPointerDown={(event) => {
            if (isOpen || event.button !== 0 || event.ctrlKey) return;
            cleanupRef.current?.();
            openedByPointerDownRef.current = true;
            cleanupRef.current = holdPopoverInvoker(event.currentTarget, triggerProps["aria-controls"]);
            handleOpenChange(true);
          }}
          onClickCapture={(event) => {
            if (event.currentTarget.hasAttribute("popovertarget")) {
              event.preventDefault();
              event.currentTarget.removeAttribute("popovertarget");
            }
            if (openedByPointerDownRef.current) {
              openedByPointerDownRef.current = false;
              event.stopPropagation();
            }
          }}
          onClick={(event) => {
            if (openedByPointerDownRef.current) {
              openedByPointerDownRef.current = false;
              return;
            }
            triggerProps.onClick(event);
          }}
          className="flex min-h-10 cursor-pointer items-center gap-2 rounded-input border border-border bg-surface px-3 text-sm text-text transition-colors hover:bg-surface-hover"
        >
          {triggerContent}
        </button>
      )}
    </Popover>
  );
}

export function RunsToolbar({ search, kind, status, from, to, onChange, onClear }: Props) {
  const { t } = useTranslation();
  const [searchDraft, setSearchDraft] = useState(search);
  const [timeOpen, setTimeOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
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
    setTimeOpen(false);
    setFiltersOpen(false);
    onClear();
  };
  const filters = Number(Boolean(kind)) + Number(Boolean(status));
  const active = Boolean(filters || from || to || searchDraft);
  const changeDate = (key: "from" | "to", value: string) => {
    if (!value) {
      onChange({ [key]: null });
      return;
    }
    const parsed = Date.parse(value);
    onChange({ [key]: Number.isFinite(parsed) ? new Date(parsed).toISOString() : value });
  };
  const applyPreset = (hours: number) => {
    onChange({
      from: new Date(Date.now() - hours * 3_600_000).toISOString(),
      to: null,
    });
  };
  const fromLocal = from ? (localDatetime(from) as ISODateTimeString) : undefined;
  const toLocal = to ? (localDatetime(to) as ISODateTimeString) : undefined;

  return <div className="relative z-10 mt-4 flex flex-wrap items-center gap-2">
    <label className="relative min-w-0 flex-[1_1_220px]">
      <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
      <input aria-label={t("runs.search")} value={searchDraft} placeholder={t("runs.searchPlaceholder")} onChange={(e) => editSearch(e.target.value)} className={`${inputClass} pl-10`} />
    </label>
    <ToolbarPopover
      label={t("runs.timeWindow")}
      isOpen={timeOpen}
      onOpenChange={setTimeOpen}
      width="min(360px, calc(100vw - 24px))"
      triggerContent={<><CalendarDays size={16} />{t("runs.timeWindow")}{(from || to) && <span className="h-2 w-2 rounded-full bg-accent" />}</>}
    >
      <div className="ui-popover space-y-3 rounded-card p-4 text-text">
        <p className="text-xs leading-5 text-muted">{t("runs.timeWindowHint")}</p>
        <div role="group" aria-label={t("runs.presetsLabel")} className="flex flex-wrap items-center gap-1.5">
          {TIME_PRESETS.map((preset) => (
            <Button
              key={preset.hours}
              variant="secondary"
              size="sm"
              label={t(preset.key)}
              onClick={() => applyPreset(preset.hours)}
            />
          ))}
          {(from || to) && (
            <Button
              variant="ghost"
              size="sm"
              label={t("runs.clearTimeWindow")}
              onClick={() => onChange({ from: null, to: null })}
            />
          )}
        </div>
        <DateTimeInput
          label={t("runs.from")}
          size="sm"
          hasClear
          value={fromLocal}
          onChange={(next) => changeDate("from", next ?? "")}
        />
        <DateTimeInput
          label={t("runs.to")}
          size="sm"
          hasClear
          value={toLocal}
          onChange={(next) => changeDate("to", next ?? "")}
        />
      </div>
    </ToolbarPopover>
    <ToolbarPopover
      label={t("runs.filters")}
      isOpen={filtersOpen}
      onOpenChange={setFiltersOpen}
      width="min(280px, calc(100vw - 24px))"
      triggerContent={<><SlidersHorizontal size={16} />{t("runs.filters")}{filters > 0 && <span className="rounded bg-surface-2 px-1.5 text-xs">{filters}</span>}</>}
    >
      <div className="ui-popover space-y-3 rounded-card p-4 text-text">
        <div className="text-sm text-text"><span className="mb-1 block text-ui-caption font-medium text-muted">{t("runs.kindFilter")}</span><SettingsSelectMenu variant="field" ariaLabel={t("runs.kindFilter")} value={kind || "all"} options={[{ value: "all", label: t("runs.allKinds") }, ...RUN_KINDS.map((value) => ({ value, label: t(`runs.kind.${value}`) }))]} onSelect={(next) => onChange({ kind: next === "all" ? null : next })} /></div>
        <div className="text-sm text-text"><span className="mb-1 block text-ui-caption font-medium text-muted">{t("runs.statusFilter")}</span><SettingsSelectMenu variant="field" ariaLabel={t("runs.statusFilter")} value={status || "all"} options={[{ value: "all", label: t("runs.allStatuses") }, ...RUN_STATUSES.map((value) => ({ value, label: t(`runs.status.${value}`) }))]} onSelect={(next) => onChange({ status: next === "all" ? null : next })} /></div>
      </div>
    </ToolbarPopover>
    {active && (
      <Button
        variant="ghost"
        size="sm"
        icon={<X size={14} />}
        label={t("runs.clearFilters")}
        onClick={clear}
      />
    )}
    {(kind || status || from || to) && <p className="basis-full text-xs text-muted" aria-live="polite">{[kind && t(`runs.kind.${kind}`), status && t(`runs.status.${status}`), from && `${t("runs.from")} ${formatDateTime(from)}`, to && `${t("runs.to")} ${formatDateTime(to)}`].filter(Boolean).join(" · ")}</p>}
  </div>;
}
