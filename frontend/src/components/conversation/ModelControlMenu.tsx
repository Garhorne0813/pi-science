import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSubMenu,
} from "@astryxdesign/core/DropdownMenu";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { Check, ChevronDown, Cpu, Search } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { AvailableModel } from "../../lib/client/pi-science-client";
import { cn } from "../../lib/ui";

const EN_THINKING_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

const ZH_THINKING_LABELS: Record<string, string> = {
  off: "关闭",
  minimal: "最小",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

const PAGE_BUTTON_CLASS =
  "inline-flex h-7 cursor-pointer items-center rounded-small px-2 text-ui-caption text-text transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/30 disabled:cursor-not-allowed disabled:opacity-40";

type MenuLabels = {
  model: string;
  effort: string;
  context: string;
  threshold: string;
  nearThreshold: string;
  trigger: string;
  searchPlaceholder: string;
  searchEmpty: string;
  back: string;
};

type ModelGroup = { provider: string; models: AvailableModel[] };

export function ModelControlMenu({
  models,
  selectedModel,
  needsModelSwitch = false,
  thinking,
  thinkingLevels,
  contextTokens,
  contextWindow,
  contextPercent,
  compactionEnabled,
  compactionThresholdPercent,
  disabled = false,
  triggerRef,
  onModelChange,
  onThinkingChange,
}: {
  models: AvailableModel[];
  selectedModel: string;
  needsModelSwitch?: boolean;
  thinking: string;
  thinkingLevels: string[];
  contextTokens?: number | null;
  contextWindow?: number | null;
  contextPercent?: number | null;
  compactionEnabled?: boolean;
  compactionThresholdPercent?: number | null;
  disabled?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onModelChange: (model: string) => void;
  onThinkingChange: (level: string) => void;
}) {
  const { i18n, t } = useTranslation();
  const isChinese = i18n.resolvedLanguage?.startsWith("zh") ?? false;
  const astryxLocale = isChinese ? "zh-CN" : "en";
  const narrow = useNarrowMenu();
  const summaryId = useId();
  const [open, setOpen] = useState(false);
  const [modelSubOpen, setModelSubOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const modelRadioGroupRef = useRef<HTMLDivElement>(null);

  const index = useMemo(
    () => ({
      byId: new Map(models.map((model) => [model.id, model])),
      search: models.map((model) => ({ model, key: `${model.id} ${model.model} ${model.label}`.toLowerCase() })),
    }),
    [models],
  );
  const selectedModelInfo = index.byId.get(selectedModel);
  const modelLabel =
    selectedModelInfo?.model ||
    (needsModelSwitch ? t("conversation.switchModel") : selectedModel || (isChinese ? "选择模型" : "Select model"));
  const thinkingLabel = formatThinkingLabel(thinking, isChinese);
  const effectiveWindow = contextWindow || selectedModelInfo?.context_window || null;
  const contextSummary = `${formatTokens(contextTokens)} / ${formatTokens(effectiveWindow)}`;
  const labels: MenuLabels = isChinese
    ? {
        model: "模型",
        effort: "推理强度",
        context: "上下文",
        threshold: "自动压缩阈值",
        nearThreshold: "接近自动压缩阈值",
        trigger: "选择模型、推理强度并查看上下文",
        searchPlaceholder: "搜索模型",
        searchEmpty: "无匹配模型",
        back: t("conversation.modelMenu.back"),
      }
    : {
        model: "Model",
        effort: "Effort",
        context: "Context",
        threshold: "Auto-compaction threshold",
        nearThreshold: "Approaching auto-compaction threshold",
        trigger: "Select model and thinking level and view context",
        searchPlaceholder: "Search models",
        searchEmpty: "No matching models",
        back: t("conversation.modelMenu.back"),
      };
  const nearCompaction =
    Boolean(compactionEnabled) &&
    compactionThresholdPercent != null &&
    contextPercent != null &&
    contextPercent >= compactionThresholdPercent - 10;
  const ringPercent = Math.min(100, Math.max(0, contextPercent ?? 0));
  const contextDetails = `${labels.context}: ${contextSummary}${contextPercent == null ? "" : ` · ${Math.round(contextPercent)}%`}`;
  const thresholdDetails = compactionEnabled && compactionThresholdPercent != null
    ? `${labels.threshold}: ${compactionThresholdPercent}%`
    : "";
  const contextRingLabel = [contextDetails, thresholdDetails, nearCompaction ? labels.nearThreshold : ""].filter(Boolean).join(" · ");
  const triggerSummary = `${labels.model}: ${modelLabel} · ${labels.effort}: ${thinkingLabel} · ${contextRingLabel}`;

  const normalizedQuery = useDeferredValue(modelQuery.trim().toLowerCase());
  const visibleModels = useMemo(
    () => (normalizedQuery ? index.search.filter(({ key }) => key.includes(normalizedQuery)).map(({ model }) => model) : models),
    [index, models, normalizedQuery],
  );
  const [modelPage, setModelPage] = useState(0);
  const currentPage = Math.min(modelPage, Math.max(0, Math.ceil(visibleModels.length / 50) - 1));
  useEffect(() => {
    setModelPage(0);
  }, [normalizedQuery]);
  const groups = useMemo<ModelGroup[]>(() => {
    if (!(open && modelSubOpen)) return [];
    const providers = new Map<string, AvailableModel[]>();
    for (const model of visibleModels.slice(currentPage * 50, (currentPage + 1) * 50)) {
      const entries = providers.get(model.provider) ?? [];
      entries.push(model);
      providers.set(model.provider, entries);
    }
    return [...providers].map(([provider, entries]) => ({ provider, models: entries }));
  }, [open, modelSubOpen, visibleModels, currentPage]);

  useEffect(() => {
    if (!(open && modelSubOpen && narrow)) return;
    modelSearchRef.current?.focus();
    const frame = window.requestAnimationFrame(() => {
      modelSearchRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, modelSubOpen, narrow]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setModelSubOpen(false);
      setModelQuery("");
      setModelPage(0);
    }
  };

  const handleModelSelect = (next: string) => {
    onModelChange(next);
    setModelQuery("");
    setModelPage(0);
  };

  const handleThinkingSelect = (level: string) => {
    onThinkingChange(level);
  };

  const effortDisabled = !selectedModel || thinkingLevels.length === 0;
  const submenuPresentation = narrow ? "drill-in" : "flyout";

  const i18nOverrides = useMemo(
    () => ({
      [astryxLocale]: {
        "@astryx.dropdownMenu.back": labels.back,
        "@astryx.dropdownMenu.backTo": labels.back,
      },
    }),
    [astryxLocale, labels.back],
  );

  const modelSearchHeader = (
    <div className="border-b border-faint px-1.5 pb-1.5 pt-1">
      <div className="flex h-8 items-center gap-1.5 rounded-input bg-surface-2 px-2">
        <Search size={12} className="shrink-0 text-muted" />
        <input
          ref={modelSearchRef}
          type="text"
          value={modelQuery}
          onChange={(event) => setModelQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const items = Array.from(
                modelRadioGroupRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [],
              );
              const target = event.key === "ArrowDown" ? items[0] : items.at(-1);
              target?.focus();
            }
          }}
          placeholder={labels.searchPlaceholder}
          aria-label={labels.searchPlaceholder}
          autoFocus={narrow}
          data-autofocus={narrow ? "" : undefined}
          className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none placeholder:text-muted"
        />
      </div>
    </div>
  );

  const modelPaginationFooter =
    visibleModels.length > 50 ? (
      <div className="flex items-center justify-between gap-2 border-t border-faint px-1.5 py-1">
        <button
          type="button"
          disabled={currentPage === 0}
          onClick={() => setModelPage(currentPage - 1)}
          className={PAGE_BUTTON_CLASS}
        >
          {isChinese ? "上一页" : "Previous"}
        </button>
        <span className="text-ui-meta tabular-nums text-muted">
          {currentPage * 50 + 1}–{Math.min((currentPage + 1) * 50, visibleModels.length)} / {visibleModels.length}
        </span>
        <button
          type="button"
          disabled={(currentPage + 1) * 50 >= visibleModels.length}
          onClick={() => setModelPage(currentPage + 1)}
          className={PAGE_BUTTON_CLASS}
        >
          {isChinese ? "下一页" : "Next"}
        </button>
      </div>
    ) : undefined;

  return (
    <InternationalizationProvider locale={astryxLocale} overrides={i18nOverrides}>
      <DropdownMenu
        isMenuOpen={open}
        onOpenChange={handleOpenChange}
        placement="above"
        alignment="start"
        menuWidth={narrow ? 360 : 232}
        menuMaxHeight={360}
        data-side="top"
        aria-label={open ? labels.trigger : undefined}
        footer={
          <div className={cn("px-2 pb-1 pt-2 text-xs [overflow-wrap:anywhere]", nearCompaction ? "text-warn-text" : "text-muted")}>
            <div>{contextDetails}</div>
            {thresholdDetails && <div>{thresholdDetails}</div>}
            {nearCompaction && <div>{labels.nearThreshold}</div>}
          </div>
        }
        renderTrigger={(triggerProps) => (
          <button
            {...triggerProps}
            ref={(element) => { triggerProps.ref(element); if (triggerRef) triggerRef.current = element; }}
            type="button"
            disabled={disabled}
            aria-label={labels.trigger}
            aria-describedby={summaryId}
            title={triggerSummary}
            className="composer-model-trigger flex h-7 min-h-0 min-w-0 max-w-[420px] items-center gap-2 rounded-input px-2.5 text-left text-xs text-text outline-none transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className={cn("composer-model-label min-w-0 truncate", needsModelSwitch && "text-warn-text")}>{modelLabel}</span>
            <span className="composer-model-effort shrink-0 whitespace-nowrap text-muted">{thinkingLabel}</span>
            <span className={cn("composer-model-indicator relative shrink-0", contextPercent == null && "composer-model-no-context")}>
              <Cpu
                aria-hidden="true"
                size={12}
                className={cn("composer-model-icon absolute inset-0 m-auto", needsModelSwitch && "text-warn-text")}
                strokeWidth={needsModelSwitch ? 2.75 : 2}
              />
              {contextPercent != null && (
                <svg
                  role="img"
                  aria-label={contextRingLabel}
                  viewBox="0 0 16 16"
                  className="composer-model-ring h-3.5 w-3.5 -rotate-90"
                  fill="none"
                >
                  <circle cx="8" cy="8" r="5.5" stroke="var(--border)" strokeWidth="2" />
                  <circle
                    cx="8"
                    cy="8"
                    r="5.5"
                    pathLength="100"
                    stroke={nearCompaction ? "var(--warn)" : "var(--accent)"}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeDasharray={`${ringPercent} 100`}
                  />
                </svg>
              )}
            </span>
            <ChevronDown
              aria-hidden="true"
              size={13}
              className={cn("composer-model-chevron shrink-0 text-muted transition-transform duration-150", open && "rotate-180")}
            />
            <span id={summaryId} hidden>{triggerSummary}</span>
          </button>
        )}
      >
        <DropdownMenuSubMenu
          label={
            <span className="flex w-full min-w-0 items-center gap-3">
              <span className="font-medium">{labels.model}</span>
              <span className={cn("ml-auto max-w-[120px] truncate", needsModelSwitch ? "text-warn-text" : "text-muted")}>{modelLabel}</span>
            </span>
          }
          presentation={submenuPresentation}
          menuWidth={360}
          onOpenChange={setModelSubOpen}
          header={modelSearchHeader}
          footer={modelPaginationFooter}
        >
          {open && modelSubOpen &&
            (groups.length === 0 ? (
              <p className="px-2.5 py-4 text-center text-[11px] text-muted">{labels.searchEmpty}</p>
            ) : (
              <DropdownMenuRadioGroup
                ref={modelRadioGroupRef}
                value={selectedModel}
                onChange={handleModelSelect}
                label={labels.model}
              >
                {groups.map((group) => (
                  <DropdownMenuGroup key={group.provider} title={group.provider}>
                    {group.models.map((item) => (
                      <DropdownMenuRadioItem
                        key={item.id}
                        value={item.id}
                        label={<span className="block whitespace-normal [overflow-wrap:anywhere]">{item.model}</span>}
                        endContent={item.id === selectedModel ? <Check size={14} strokeWidth={2.25} className="shrink-0 text-accent" aria-hidden="true" /> : undefined}
                        className={cn("[&_.astryx-dropdown-menu-radio]:hidden", item.id === selectedModel && "bg-accent-soft")}
                      />
                    ))}
                  </DropdownMenuGroup>
                ))}
              </DropdownMenuRadioGroup>
            ))}
        </DropdownMenuSubMenu>

        <DropdownMenuSubMenu
          label={
            <span className="flex w-full min-w-0 items-center gap-3">
              <span className="font-medium">{labels.effort}</span>
              <span className="ml-auto text-muted">{thinkingLabel}</span>
            </span>
          }
          isDisabled={effortDisabled}
          presentation={submenuPresentation}
          menuWidth={180}
        >
          {open && !effortDisabled && (
            <DropdownMenuRadioGroup
              value={thinking}
              onChange={handleThinkingSelect}
              label={labels.effort}
            >
              {thinkingLevels.map((level) => (
                <DropdownMenuRadioItem
                  key={level}
                  value={level}
                  label={formatThinkingLabel(level, isChinese)}
                  endContent={level === thinking ? <Check size={14} strokeWidth={2.25} className="shrink-0 text-accent" aria-hidden="true" /> : undefined}
                  className={cn("[&_.astryx-dropdown-menu-radio]:hidden", level === thinking && "bg-accent-soft")}
                />
              ))}
            </DropdownMenuRadioGroup>
          )}
        </DropdownMenuSubMenu>
      </DropdownMenu>
    </InternationalizationProvider>
  );
}

const NARROW_MENU_QUERY = "(max-width: 639px)";

function subscribeNarrow(onStoreChange: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const media = window.matchMedia(NARROW_MENU_QUERY);
  media.addEventListener("change", onStoreChange);
  return () => media.removeEventListener("change", onStoreChange);
}

function narrowSnapshot() {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_MENU_QUERY).matches;
}

function useNarrowMenu() {
  return useSyncExternalStore(subscribeNarrow, narrowSnapshot, () => false);
}

function formatTokens(value?: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

function formatThinkingLabel(level: string, isChinese: boolean) {
  const labels = isChinese ? ZH_THINKING_LABELS : EN_THINKING_LABELS;
  return labels[level] || level;
}
