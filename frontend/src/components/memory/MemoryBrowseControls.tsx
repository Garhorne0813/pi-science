import { useTranslation } from "react-i18next";
import { Button } from "../ui/controls";

export type MemoryFilter = "all" | "profile" | "project" | "pending" | "archived";

export function MemoryBrowseControls({
  filter,
  pending,
  onChange,
}: {
  filter: MemoryFilter;
  pending: number | null | undefined;
  onChange: (filter: MemoryFilter) => void;
}) {
  const { t } = useTranslation();
  const filters: MemoryFilter[] = ["all", "profile", "project", "pending"];
  if (filter === "archived") filters.push("archived");
  return (
    <div role="group" aria-label={t("memory.filter.label")} className="flex gap-2 overflow-x-auto sm:flex-wrap">
      {filters.map((value) => (
        <Button
          key={value}
          aria-pressed={filter === value}
          onClick={() => onChange(value)}
          className="shrink-0 max-sm:min-h-11 text-ui-label aria-pressed:border-strong aria-pressed:bg-surface-selected aria-pressed:text-text"
        >
          {t(`memory.browse.${value}`)}
          {value === "pending" ? ` (${pending === null ? t("common.unknownCount") : pending ?? "…"})` : ""}
        </Button>
      ))}
    </div>
  );
}
