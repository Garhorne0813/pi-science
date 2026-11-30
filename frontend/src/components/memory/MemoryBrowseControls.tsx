import { useEffect, useState } from "react";
import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { SlidersHorizontal, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SettingsSelectMenu } from "../settings/SettingsSelectMenu";

export type MemoryFilters = {
  status: string;
  kind: string;
  scope: string;
  categoryId: string;
  sort: string;
};
export function MemoryBrowseControls({
  filters,
  categories,
  hasQuery,
  active,
  update,
  clear,
}: {
  filters: MemoryFilters;
  categories: Array<{ id: string; name: string }>;
  hasQuery: boolean;
  active: boolean;
  update: (patch: Partial<MemoryFilters>) => void;
  clear: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(filters);
  const defaultSort = hasQuery ? "relevance" : "updated_desc";
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 640px)");
    const close = () => {
      if (media.matches) setOpen(false);
    };
    media.addEventListener("change", close);
    return () => media.removeEventListener("change", close);
  }, []);
  const options = (group: string, values: string[]) => [
    { value: "", label: t("memory.filter.all") },
    ...values.map((value) => ({ value, label: t(`memory.${group}.${value}`) })),
  ];
  const fields: Array<{
    field: keyof MemoryFilters;
    options: Array<{ value: string; label: string }>;
  }> = [
    {
      field: "status",
      options: options("statusLabel", [
        "active",
        "approved",
        "pending_review",
        "needs_review",
        "archived",
        "rejected",
        "superseded",
      ]),
    },
    {
      field: "kind",
      options: options("kindLabel", [
        "preference",
        "workflow",
        "environment",
        "reference",
        "observation",
        "finding",
        "decision",
      ]),
    },
    {
      field: "scope",
      options: options("scopeLabel", [
        "profile",
        "project",
        "artifact",
        "frame",
      ]),
    },
    ...(categories.length
      ? [
          {
            field: "categoryId" as const,
            options: [
              { value: "", label: t("memory.filter.all") },
              ...categories.map((c) => ({ value: c.id, label: c.name })),
            ],
          },
        ]
      : []),
    {
      field: "sort",
      options: [
        ...(hasQuery
          ? [{ value: "relevance", label: t("memory.sort.relevance") }]
          : []),
        { value: "updated_desc", label: t("memory.sort.updated_desc") },
        { value: "created_desc", label: t("memory.sort.created_desc") },
      ],
    },
  ];
  const count = fields.filter(({ field }) =>
    field === "sort" ? filters.sort !== defaultSort : !!filters[field],
  ).length;
  const summary = fields
    .filter(({ field }) => field === "sort" || filters[field])
    .map(
      ({ field, options }) =>
        options.find((o) => o.value === filters[field])?.label,
    )
    .filter(Boolean)
    .join(" · ");
  const select = (
    { field, options }: (typeof fields)[number],
    mobile = false,
  ) => (
    <label
      key={field}
      className={
        mobile
          ? "flex min-h-14 items-center justify-between gap-4 py-2 text-ui-label text-text"
          : "flex min-w-0 flex-col gap-1 text-ui-caption text-muted sm:w-36"
      }
    >
      <span className="shrink-0">{t(`memory.filter.${field}`)}</span>
      <SettingsSelectMenu
        ariaLabel={t(`memory.filter.${field}`)}
        value={(mobile ? draft : filters)[field]}
        options={options}
        onSelect={(value) =>
          mobile
            ? setDraft((previous) => ({ ...previous, [field]: value }))
            : update({ [field]: value })
        }
        variant={mobile ? "row" : "compact"}
        className={mobile ? "min-h-11 w-auto max-w-[65%]" : "w-full"}
      />
    </label>
  );
  return (
    <>
      <div className="hidden min-w-0 flex-wrap items-end gap-2 sm:flex">
        {fields.map((f) => select(f))}
        {active && (
          <button
            className="min-h-9 rounded-input px-3 text-ui-caption text-muted hover:bg-surface-hover"
            onClick={clear}
          >
            {t("memory.clearFilters")}
          </button>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2 sm:hidden">
        <button
          type="button"
          aria-label={t("memory.filters")}
          onClick={() => {
            setDraft({ ...filters });
            setOpen(true);
          }}
          className="flex min-h-11 shrink-0 items-center gap-2 rounded-input border border-border px-3 text-ui-caption"
        >
          <SlidersHorizontal size={14} />
          {t("memory.filterButton")}
          {count > 0 && (
            <span className="rounded bg-accent-soft px-1.5 text-accent">
              {count}
            </span>
          )}
        </button>
        <p
          className="min-w-0 flex-1 truncate text-ui-caption text-muted"
          title={summary}
        >
          {summary}
        </p>
        {active && (
          <button
            type="button"
            aria-label={t("memory.clearFilters")}
            className="flex h-11 w-9 shrink-0 items-center justify-center rounded-input text-muted hover:bg-surface-hover"
            onClick={clear}
          >
            <X size={14} />
          </button>
        )}
      </div>
      <BottomSheet
        isOpen={open}
        onOpenChange={(value) => {
          if (value) setDraft({ ...filters });
          setOpen(value);
        }}
        label={t("memory.filters")}
        height="85dvh"
        padding={0}
        purpose="info"
        className="ui-dialog"
      >
        <div className="flex h-full min-h-0 flex-col">
          <header className="flex shrink-0 items-center justify-between border-b border-faint px-4 py-3">
            <h2 className="text-ui-title font-semibold text-text">
              {t("memory.filters")}
            </h2>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={() => setOpen(false)}
              className="flex h-11 w-11 items-center justify-center rounded-input text-muted hover:bg-surface-hover"
            >
              <X size={18} />
            </button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4">
            <div className="divide-y divide-faint">
              {fields.map((f) => select(f, true))}
            </div>
          </div>
          <footer className="flex shrink-0 gap-3 border-t border-faint px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <button
              type="button"
              className="min-h-11 flex-1 rounded-input border border-border text-ui-label"
              onClick={() =>
                setDraft({
                  status: "",
                  kind: "",
                  scope: "",
                  categoryId: "",
                  sort: defaultSort,
                })
              }
            >
              {t("memory.resetFilters")}
            </button>
            <button
              type="button"
              className="min-h-11 flex-1 rounded-input bg-accent-fill text-ui-label font-medium text-accent-fg"
              onClick={() => {
                update(draft);
                setOpen(false);
              }}
            >
              {t("memory.applyFilters")}
            </button>
          </footer>
        </div>
      </BottomSheet>
    </>
  );
}
