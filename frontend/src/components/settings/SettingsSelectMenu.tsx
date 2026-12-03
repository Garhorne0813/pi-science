import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@astryxdesign/core/Popover";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "../../lib/ui";
import { holdPopoverInvoker } from "../ui/popover-press";

export interface SettingsSelectOption {
  value: string;
  label: string;
  hint?: string;
}

type SettingsSelectVariant = "row" | "field" | "compact";

const MENU_CONTENT_CLASS =
  "ui-popover z-[130] min-w-[11rem] max-w-[min(20rem,calc(100vw-16px))] max-h-[min(22rem,70dvh)] rounded-card p-1.5 text-ui-label text-text outline-none";
const MENU_ITEM_CLASS =
  "flex w-full min-h-9 cursor-default select-none items-center gap-2 rounded-small px-2.5 py-1.5 text-left text-ui-label text-text outline-none transition-colors hover:bg-surface-hover focus-visible:bg-surface-hover disabled:opacity-40";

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

/** Select menu backed by Astryx Popover and semantic radio-menu items.
 *  Replaces the native browser select across Settings, Memory, Runs, and Projects
 *  without Radix typeahead/input focus conflicts. */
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
  const openedByPointerDownRef = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const clickCleanupRef = useRef<(() => void) | null>(null);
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
  const results = useMemo(() => {
    const matches: SettingsSelectOption[] = [];
    if (open) {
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
  }, [index, normalizedQuery, maxVisibleOptions, open]);

  useEffect(() => {
    if (!(open && searchable)) return;
    searchRef.current?.focus();
  }, [open, searchable]);

  const moveFocus = (delta: number | "first" | "last") => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    if (items.length === 0) return;
    if (delta === "first") {
      items[0].focus();
      return;
    }
    if (delta === "last") {
      items[items.length - 1].focus();
      return;
    }
    const active = document.activeElement instanceof HTMLButtonElement ? items.indexOf(document.activeElement) : -1;
    const next = active === -1 ? (delta > 0 ? 0 : items.length - 1) : (active + delta + items.length) % items.length;
    items[next].focus();
  };

  useEffect(() => () => clickCleanupRef.current?.(), []);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      openedByPointerDownRef.current = false;
      clickCleanupRef.current?.();
      clickCleanupRef.current = null;
      setQuery("");
    }
  };

  const alignment = align ?? (variant === "row" ? "end" : "start");

  const menuContent = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      className={cn(
        MENU_CONTENT_CLASS,
        searchable ? "overflow-hidden" : "overflow-y-auto overscroll-contain",
        variant === "field" && "w-full",
        contentClassName,
      )}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          moveFocus(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveFocus(-1);
        } else if (event.key === "Home" && document.activeElement !== searchRef.current) {
          event.preventDefault();
          moveFocus("first");
        } else if (event.key === "End" && document.activeElement !== searchRef.current) {
          event.preventDefault();
          moveFocus("last");
        }
      }}
    >
      {searchable && (
        <div className="mb-1.5 border-b border-faint pb-2">
          <div className="flex h-9 items-center gap-2 rounded-input bg-surface-2 px-2.5">
            <Search size={13} className="shrink-0 text-muted" />
            <input
              ref={searchRef}
              type="text"
              data-autofocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="min-w-0 flex-1 bg-transparent text-ui-label text-text outline-none placeholder:text-muted"
            />
          </div>
        </div>
      )}
      <div className={searchable ? "max-h-[min(16rem,60dvh)] overflow-y-auto overscroll-contain" : undefined}>
        {results.options.map((option) => {
          const checked = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              onClick={() => {
                onSelect(option.value);
                handleOpenChange(false);
              }}
              className={cn(MENU_ITEM_CLASS, checked && selectionClassName)}
            >
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
              {option.hint && (
                <span aria-hidden="true" className="max-w-[9rem] shrink-0 truncate font-mono text-ui-caption text-muted">
                  {option.hint}
                </span>
              )}
              {checked && <Check size={14} className="shrink-0 text-accent" />}
            </button>
          );
        })}
        {results.more && <p className="px-2.5 py-3 text-ui-caption text-muted">{moreResultsLabel}</p>}
        {results.options.length === 0 && (
          <p className="px-2.5 py-4 text-center text-ui-caption text-muted">{emptyMessage}</p>
        )}
      </div>
    </div>
  );

  return (
    <Popover
      role="none"
      isOpen={open}
      onOpenChange={handleOpenChange}
      isEnabled={!disabled}
      placement="below"
      alignment={alignment}
      padding={0}
      width={variant === "row" ? "auto" : undefined}
      hasAutoFocus
      hasCloseButton={false}
      className="z-[130] bg-transparent shadow-none border-0"
      content={open ? menuContent : null}
    >
      {(triggerProps) => (
        <button
          ref={triggerProps.ref}
          type="button"
          aria-label={`${ariaLabel}: ${display}`}
          aria-haspopup="menu"
          aria-expanded={triggerProps["aria-expanded"]}
          aria-controls={triggerProps["aria-controls"]}
          disabled={disabled}
          autoFocus={autoFocus}
          onPointerDown={(event) => {
            if (disabled || open || event.button !== 0 || event.ctrlKey) return;
            clickCleanupRef.current?.();
            openedByPointerDownRef.current = true;
            clickCleanupRef.current = holdPopoverInvoker(event.currentTarget, triggerProps["aria-controls"]);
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
            if (disabled) return;
            if (openedByPointerDownRef.current) {
              openedByPointerDownRef.current = false;
              return;
            }
            triggerProps.onClick(event);
          }}
          className={cn(TRIGGER_BASE, TRIGGER_CLASSES[variant], className)}
        >
          <span className="min-w-0 flex-1 truncate">{display}</span>
          <ChevronDown
            size={14}
            className={cn(
              "shrink-0 text-muted transition-transform duration-fast",
              open && "rotate-180",
            )}
          />
        </button>
      )}
    </Popover>
  );
}
