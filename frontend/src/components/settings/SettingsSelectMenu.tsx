import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@astryxdesign/core/DropdownMenu";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "../../lib/ui";

export interface SettingsSelectOption {
  value: string;
  label: string;
  hint?: string;
}

type SettingsSelectVariant = "row" | "field" | "compact";

/** Design cap for the menu; Astryx clamps further to the available viewport space. */
const MENU_MAX_BLOCK = 22 * 16;

const TRIGGER_BASE =
  "group inline-flex min-w-0 items-center gap-2 rounded-input text-text outline-none transition-[color,background-color,border-color,box-shadow] duration-fast ease-standard disabled:cursor-not-allowed disabled:text-muted disabled:opacity-70";
const TRIGGER_ROW =
  "h-10 max-w-[62%] shrink-0 px-2.5 text-sm hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent/25 aria-expanded:bg-surface-hover";
const TRIGGER_FIELD =
  "h-10 w-full border border-transparent bg-surface-2 px-3 text-left text-ui-label hover:bg-surface-hover focus-visible:border-accent/45 focus-visible:bg-surface-raised focus-visible:ring-2 focus-visible:ring-accent/20 aria-expanded:border-accent/45 aria-expanded:bg-surface-raised aria-expanded:shadow-sm";
const TRIGGER_COMPACT =
  "h-10 w-auto min-w-[6.5rem] bg-surface-2/85 px-3 text-left text-ui-label hover:bg-surface-hover focus-visible:bg-surface-raised focus-visible:ring-2 focus-visible:ring-accent/25 aria-expanded:bg-surface-raised aria-expanded:shadow-sm";
const TRIGGER_CLASSES: Record<SettingsSelectVariant, string> = {
  row: TRIGGER_ROW,
  field: TRIGGER_FIELD,
  compact: TRIGGER_COMPACT,
};

/** Select menu backed by Astryx DropdownMenu and DropdownMenuRadioGroup/RadioItem.
 *  Provides one consistent top-layer popover surface, anchor sizing, viewport
 *  clamping, and keyboard/radio semantics across Settings, Memory, Runs, and Projects. */
export function SettingsSelectMenu({
  value,
  options,
  onSelect,
  ariaLabel,
  placeholder,
  disabled = false,
  variant = "row",
  align,
  autoFocus = false,
  searchable = false,
  maxVisibleOptions,
  moreResultsLabel,
  searchPlaceholder,
  emptyMessage,
  className,
  contentClassName,
  selectionClassName = "bg-accent-soft",
}: {
  value: string;
  options: SettingsSelectOption[];
  onSelect: (value: string) => void;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  variant?: SettingsSelectVariant;
  align?: "start" | "center" | "end";
  autoFocus?: boolean;
  searchable?: boolean;
  maxVisibleOptions?: number;
  moreResultsLabel?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  className?: string;
  contentClassName?: string;
  selectionClassName?: string;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const radioGroupRef = useRef<HTMLDivElement>(null);
  const index = useMemo(() => ({
    byValue: new Map(options.map((option) => [option.value, option])),
    entries: options.map((option) => ({
      option,
      label: option.label.toLowerCase(),
      value: option.value.toLowerCase(),
      hint: (option.hint ?? "").toLowerCase(),
    })),
  }), [options]);
  const selected = index.byValue.get(value);
  const display = selected?.label ?? placeholder ?? value;
  const normalizedQuery = useDeferredValue(query.trim().toLowerCase());
  const isOpen = open && !disabled;

  const results = useMemo(() => {
    const matches: SettingsSelectOption[] = [];
    if (isOpen) {
      for (const entry of index.entries) {
        if (
          normalizedQuery &&
          !entry.label.includes(normalizedQuery) &&
          !entry.value.includes(normalizedQuery) &&
          !entry.hint.includes(normalizedQuery)
        ) {
          continue;
        }
        matches.push(entry.option);
        if (maxVisibleOptions && matches.length > maxVisibleOptions) break;
      }
    }
    return {
      options: maxVisibleOptions ? matches.slice(0, maxVisibleOptions) : matches,
      more: Boolean(maxVisibleOptions && matches.length > maxVisibleOptions),
    };
  }, [index, normalizedQuery, maxVisibleOptions, isOpen]);

  useEffect(() => {
    if (!(isOpen && searchable)) return;
    // Focus immediately and again on the next frame after Astryx's own
    // DropdownMenu post-open rAF focus pass so typing lands in the search box.
    searchRef.current?.focus();
    const frame = window.requestAnimationFrame(() => {
      searchRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen, searchable]);

  const handleOpenChange = (next: boolean) => {
    if (disabled && next) return;
    setOpen(next);
    if (!next) setQuery("");
  };

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      setQuery("");
    }
  }, [disabled]);

  const alignment = align ?? (variant === "row" ? "end" : "start");
  const searchHeader = searchable ? (
    <div className="min-w-0 border-b border-faint px-1.5 pb-1.5 pt-1">
      <div className="flex h-9 min-w-0 items-center gap-2 rounded-input bg-surface-2 px-2.5">
        <Search size={13} className="shrink-0 text-muted" />
        <input
          ref={searchRef}
          type="text"
          data-autofocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const items = Array.from(
                radioGroupRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [],
              );
              const target = event.key === "ArrowDown" ? items[0] : items.at(-1);
              target?.focus();
            }
          }}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className="min-w-0 flex-1 bg-transparent text-ui-label text-text outline-none placeholder:text-muted"
        />
      </div>
    </div>
  ) : undefined;

  const moreFooter =
    results.more && moreResultsLabel ? (
      <p className="border-t border-faint px-2.5 py-2 text-ui-caption text-muted">{moreResultsLabel}</p>
    ) : undefined;

  return (
    <DropdownMenu
      isMenuOpen={isOpen}
      onOpenChange={handleOpenChange}
      placement="below"
      alignment={alignment}
      menuMaxHeight={MENU_MAX_BLOCK}
      aria-label={isOpen ? ariaLabel : undefined}
      header={searchHeader}
      footer={moreFooter}
      className={cn(
        "settings-select-menu",
        searchable && "settings-select-searchable",
        contentClassName,
      )}
      renderTrigger={(triggerProps) => (
        <button
          {...triggerProps}
          type="button"
          aria-label={`${ariaLabel}: ${display}`}
          disabled={disabled}
          autoFocus={autoFocus}
          className={cn(TRIGGER_BASE, TRIGGER_CLASSES[variant], className)}
        >
          <span className="min-w-0 flex-1 truncate">{display}</span>
          <ChevronDown
            size={14}
            className={cn(
              "shrink-0 text-muted transition-transform duration-fast",
              isOpen && "rotate-180",
            )}
          />
        </button>
      )}
    >
      {isOpen &&
        (results.options.length > 0 ? (
          <DropdownMenuRadioGroup
            ref={radioGroupRef}
            value={value}
            onChange={(next) => {
              onSelect(next);
              setQuery("");
            }}
            label={ariaLabel}
          >
            {results.options.map((option) => {
              const checked = option.value === value;
              return (
                <DropdownMenuRadioItem
                  key={option.value}
                  value={option.value}
                  label={<span className="block whitespace-normal [overflow-wrap:anywhere]">{option.label}</span>}
                  endContent={
                    option.hint || checked ? (
                      <span className="settings-select-end flex min-w-0 shrink items-center gap-2" aria-hidden="true">
                        {option.hint && <span className="max-w-[9rem] min-w-0 whitespace-normal font-mono text-ui-caption text-muted [overflow-wrap:anywhere]">{option.hint}</span>}
                        {checked && <Check size={14} strokeWidth={2.25} className="shrink-0 text-accent" />}
                      </span>
                    ) : undefined
                  }
                  className={cn("[&_.astryx-dropdown-menu-radio]:hidden", checked && selectionClassName)}
                />
              );
            })}
          </DropdownMenuRadioGroup>
        ) : (
          <p className="px-2.5 py-4 text-center text-ui-caption text-muted">{emptyMessage}</p>
        ))}
    </DropdownMenu>
  );
}
