import { useTranslation } from "react-i18next";
import { memoryButton } from "./memory-ui";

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
    <div role="group" aria-label={t("memory.filter.label")} className="flex flex-wrap gap-2">
      {filters.map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={filter === value}
          onClick={() => onChange(value)}
          className={memoryButton + (filter === value ? " border-accent text-accent" : "")}
        >
          {t(`memory.browse.${value}`)}
          {value === "pending" ? ` (${pending === null ? t("common.unknownCount") : pending ?? "…"})` : ""}
        </button>
      ))}
    </div>
  );
}
