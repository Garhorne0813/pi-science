import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, inputClass } from "../ui/controls";

export function RunsToolbar({
  sessionPicker,
  search,
  onlyErrors,
  onSearch,
  onOnlyErrors,
}: {
  sessionPicker: ReactNode;
  search: string;
  onlyErrors: boolean;
  onSearch: (value: string) => void;
  onOnlyErrors: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-2">
        <label className="relative min-w-0 flex-[2_1_16rem]">
          <Search
            size={16}
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            aria-label={t("runs.search")}
            placeholder={t("runs.search")}
            className={`${inputClass} w-full pl-9`}
            value={search}
            onChange={(event) => onSearch(event.target.value)}
          />
        </label>
        <div className="min-w-0 flex-[1_1_16rem]">{sessionPicker}</div>
      </div>
      <div role="group" aria-label={t("runs.filter")} className="flex flex-wrap gap-2">
        {[false, true].map((value) => (
          <Button
            key={String(value)}
            aria-pressed={onlyErrors === value}
            className={onlyErrors === value ? "border-accent text-accent hover:border-accent" : undefined}
            onClick={() => onOnlyErrors(value)}
          >
            {t(value ? "runs.onlyErrors" : "runs.all")}
          </Button>
        ))}
      </div>
    </div>
  );
}
