import type { ReactNode } from "react";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/controls";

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
        <TextInput
          type="search"
          label={t("runs.search")}
          isLabelHidden
          placeholder={t("runs.search")}
          startIcon="search"
          size="lg"
          width="100%"
          containerClassName="min-w-0 flex-[2_1_16rem]"
          value={search}
          onChange={onSearch}
        />
        <div className="min-w-0 flex-[1_1_16rem]">{sessionPicker}</div>
      </div>
      <div role="group" aria-label={t("runs.filter")} className="flex flex-wrap gap-2">
        {[false, true].map((value) => (
          <Button
            key={String(value)}
            aria-pressed={onlyErrors === value}
            className="text-ui-label aria-pressed:border-strong aria-pressed:bg-surface-selected aria-pressed:text-text"
            onClick={() => onOnlyErrors(value)}
          >
            {t(value ? "runs.onlyErrors" : "runs.all")}
          </Button>
        ))}
      </div>
    </div>
  );
}
