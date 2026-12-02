import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";

export function RunsToolbar({
  search,
  onlyErrors,
  onSearch,
  onOnlyErrors,
}: {
  search: string;
  onlyErrors: boolean;
  onSearch: (value: string) => void;
  onOnlyErrors: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <label className="flex h-control min-w-0 flex-[1_1_240px] items-center gap-2 rounded-input border border-border bg-surface px-3 text-muted focus-within:border-accent">
        <Search size={16} aria-hidden="true" className="shrink-0" />
        <input
          type="search"
          aria-label={t("runs.search")}
          placeholder={t("runs.searchPlaceholder")}
          className="min-w-0 flex-1 bg-transparent text-sm text-text outline-none"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
      </label>
      <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 text-sm text-text">
        <input
          type="checkbox"
          className="accent-accent"
          checked={onlyErrors}
          onChange={(event) => onOnlyErrors(event.target.checked)}
        />
        {t("runs.onlyErrors")}
      </label>
    </div>
  );
}
