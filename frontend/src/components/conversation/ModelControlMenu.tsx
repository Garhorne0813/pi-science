import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Popover, usePopover } from "@astryxdesign/core/Popover";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { holdPopoverInvoker } from "../ui/popover-press";

import type { AvailableModel } from "../../lib/client/pi-science-client";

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

const MENU_CONTENT_CLASS =
  "ui-popover z-[90] min-w-[220px] max-w-[min(300px,calc(100vw-16px))] rounded-card p-1.5 text-xs text-text outline-none";
const MENU_ROOT_CLASS =
  "ui-popover z-[90] min-w-[210px] max-w-[min(260px,calc(100vw-16px))] rounded-card p-1.5 text-xs text-text outline-none";
const MENU_ITEM_CLASS =
  "flex w-full min-h-9 cursor-default select-none items-center gap-2 rounded-input px-2.5 py-2 text-left text-xs text-text outline-none transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 aria-expanded:bg-surface-2 disabled:opacity-40";
const GROUP_HEADER_CLASS = "sticky top-0 z-10 bg-surface-raised px-2.5 pb-1 pt-2 text-ui-meta font-medium text-muted";

type MenuLabels = {
  model: string;
  effort: string;
  context: string;
  threshold: string;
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
  onModelChange: (model: string) => void;
  onThinkingChange: (level: string) => void;
}) {
  const { i18n, t } = useTranslation();
  const isChinese = i18n.resolvedLanguage?.startsWith("zh") ?? false;
  const narrow = useNarrowMenu();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<"model" | "effort" | null>(null);
  const [desktopSub, setDesktopSub] = useState<"model" | "effort" | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const openedByPointerDownRef = useRef(false);
  const clickCleanupRef = useRef<(() => void) | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const effortTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clickCleanupRef.current?.(), []);

  const hideModelSub = useCallback(() => {
    setDesktopSub((current) => (current === "model" ? null : current));
  }, []);
  const hideEffortSub = useCallback(() => {
    setDesktopSub((current) => (current === "effort" ? null : current));
  }, []);

  const modelSubPopover = usePopover({
    anchorRef: modelTriggerRef,
    role: "none",
    padding: 0,
    hasAutoFocus: false,
    hasCloseButton: false,
    className: "z-[95] border-0 bg-transparent shadow-none",
    onHide: hideModelSub,
  });
  const effortSubPopover = usePopover({
    anchorRef: effortTriggerRef,
    role: "none",
    padding: 0,
    hasAutoFocus: false,
    hasCloseButton: false,
    className: "z-[95] border-0 bg-transparent shadow-none",
    onHide: hideEffortSub,
  });
  const { isOpen: modelSubOpen, show: showModelSub, hide: hideModelSubLayer } = modelSubPopover;
  const { isOpen: effortSubOpen, show: showEffortSub, hide: hideEffortSubLayer } = effortSubPopover;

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
  const roundedContextPercent = Math.round(contextPercent ?? 0);
  const contextRingLabel = `${labels.context}: ${contextSummary} · ${roundedContextPercent}%${nearCompaction ? ` · ${labels.threshold}: ${compactionThresholdPercent}%` : ""}`;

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
  const groups = useMemo(() => {
    const providers = new Map<string, AvailableModel[]>();
    for (const model of visibleModels.slice(currentPage * 50, (currentPage + 1) * 50)) {
      const entries = providers.get(model.provider) ?? [];
      entries.push(model);
      providers.set(model.provider, entries);
    }
    return [...providers].map(([provider, entries]) => ({ provider, models: entries }));
  }, [visibleModels, currentPage]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      openedByPointerDownRef.current = false;
      clickCleanupRef.current?.();
      clickCleanupRef.current = null;
      setModelQuery("");
      setModelPage(0);
      setPanel(null);
      setDesktopSub(null);
    }
  };

  const closeAll = () => handleOpenChange(false);

  const modelListProps = {
    labels,
    selectedModel,
    modelQuery,
    onModelQuery: setModelQuery,
    groups,
    visibleModels,
    currentPage,
    onPrevious: () => setModelPage(currentPage - 1),
    onNext: () => setModelPage(currentPage + 1),
    onModelChange: (next: string) => {
      onModelChange(next);
      closeAll();
    },
    isChinese,
  };

  const handleThinkingSelect = (level: string) => {
    onThinkingChange(level);
    closeAll();
  };

  const effortDisabled = !selectedModel || thinkingLevels.length === 0;

  useEffect(() => {
    const showModel = open && !narrow && desktopSub === "model";
    if (showModel && !modelSubOpen) showModelSub();
    else if (!showModel && modelSubOpen) hideModelSubLayer();

    const showEffort = open && !narrow && !effortDisabled && desktopSub === "effort";
    if (showEffort && !effortSubOpen) showEffortSub();
    else if (!showEffort && effortSubOpen) hideEffortSubLayer();
  }, [
    open,
    narrow,
    desktopSub,
    effortDisabled,
    modelSubOpen,
    showModelSub,
    hideModelSubLayer,
    effortSubOpen,
    showEffortSub,
    hideEffortSubLayer,
  ]);

  const menuBody = open ? (
    <>
      <div
        role="menu"
        data-side="top"
        aria-label={labels.trigger}
        className={MENU_ROOT_CLASS}
      >
        {narrow ? (
          panel === null ? (
            <>
              <button
                type="button"
                role="menuitem"
                className={MENU_ITEM_CLASS}
                onClick={() => setPanel("model")}
              >
                <span className="font-medium">{labels.model}</span>
                <span className="ml-auto max-w-[120px] truncate text-muted">{modelLabel}</span>
                <ChevronRight size={13} className="shrink-0 text-muted" />
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={effortDisabled}
                className={MENU_ITEM_CLASS}
                onClick={() => {
                  if (!effortDisabled) setPanel("effort");
                }}
              >
                <span className="font-medium">{labels.effort}</span>
                <span className="ml-auto text-muted">{thinkingLabel}</span>
                <ChevronRight size={13} className="shrink-0 text-muted" />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className={MENU_ITEM_CLASS}
                onClick={() => setPanel(null)}
              >
                <ChevronLeft size={13} className="shrink-0 text-muted" />
                <span className="font-medium">{labels.back}</span>
              </button>
              {panel === "model" ? (
                <ModelList {...modelListProps} autoFocusSearch />
              ) : (
                <EffortList
                  thinking={thinking}
                  thinkingLevels={thinkingLevels}
                  isChinese={isChinese}
                  onThinkingChange={handleThinkingSelect}
                />
              )}
            </>
          )
        ) : (
          <>
            <button
              ref={modelTriggerRef}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={desktopSub === "model"}
              aria-controls={modelSubPopover.id}
              className={MENU_ITEM_CLASS}
              onMouseEnter={() => setDesktopSub("model")}
              onClick={() => setDesktopSub("model")}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  setDesktopSub("model");
                }
              }}
            >
              <span className="font-medium">{labels.model}</span>
              <span className="ml-auto max-w-[120px] truncate text-muted">{modelLabel}</span>
              <ChevronRight size={13} className="shrink-0 text-muted" />
            </button>

            <button
              ref={effortTriggerRef}
              type="button"
              role="menuitem"
              disabled={effortDisabled}
              aria-haspopup="menu"
              aria-expanded={desktopSub === "effort"}
              aria-controls={effortSubPopover.id}
              className={MENU_ITEM_CLASS}
              onMouseEnter={() => {
                if (!effortDisabled) setDesktopSub("effort");
              }}
              onClick={() => {
                if (!effortDisabled) setDesktopSub("effort");
              }}
              onKeyDown={(event) => {
                if (!effortDisabled && event.key === "ArrowRight") {
                  event.preventDefault();
                  setDesktopSub("effort");
                }
              }}
            >
              <span className="font-medium">{labels.effort}</span>
              <span className="ml-auto text-muted">{thinkingLabel}</span>
              <ChevronRight size={13} className="shrink-0 text-muted" />
            </button>
          </>
        )}
      </div>
      {!narrow &&
        modelSubPopover.render(
          desktopSub === "model" ? (
            <div role="menu" aria-label={labels.model} className={MENU_CONTENT_CLASS}>
              <ModelList {...modelListProps} />
            </div>
          ) : null,
          { placement: "end", alignment: "start", offset: 11 },
        )}
      {!narrow &&
        !effortDisabled &&
        effortSubPopover.render(
          desktopSub === "effort" ? (
            <div role="menu" aria-label={labels.effort} className={MENU_CONTENT_CLASS}>
              <EffortList
                thinking={thinking}
                thinkingLevels={thinkingLevels}
                isChinese={isChinese}
                onThinkingChange={handleThinkingSelect}
              />
            </div>
          ) : null,
          { placement: "end", alignment: "start", offset: 11 },
        )}
    </>
  ) : null;

  return (
    <Popover
      role="none"
      isOpen={open}
      onOpenChange={handleOpenChange}
      isEnabled={!disabled}
      placement="above"
      alignment="start"
      width="auto"
      padding={0}
      hasAutoFocus
      hasCloseButton={false}
      className="z-[90] border-0 bg-transparent shadow-none"
      content={menuBody}
    >
      {(triggerProps) => (
        <button
          ref={triggerProps.ref}
          type="button"
          disabled={disabled}
          aria-label={labels.trigger}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={triggerProps["aria-controls"]}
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
          className="group flex h-7 min-h-0 min-w-0 max-w-[420px] items-center gap-2 rounded-input px-2.5 text-left text-xs text-text outline-none transition-colors hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent/25 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="min-w-[4rem] truncate">{modelLabel}</span>
            <span className="shrink-0 text-muted max-lg:hidden">{thinkingLabel}</span>
            {contextPercent != null && (
              <span
                role="img"
                aria-label={contextRingLabel}
                title={contextRingLabel}
                className="ml-1 shrink-0"
              >
                <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 -rotate-90" fill="none">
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
              </span>
            )}
          </span>
          <ChevronDown size={13} className={open ? "shrink-0 rotate-180 text-muted transition-transform duration-150" : "shrink-0 text-muted transition-transform duration-150"} />
        </button>
      )}
    </Popover>
  );
}

function ModelList({
  labels,
  selectedModel,
  modelQuery,
  onModelQuery,
  groups,
  visibleModels,
  currentPage,
  onPrevious,
  onNext,
  onModelChange,
  isChinese,
  autoFocusSearch = false,
}: {
  labels: MenuLabels;
  selectedModel: string;
  modelQuery: string;
  onModelQuery: (value: string) => void;
  groups: ModelGroup[];
  visibleModels: AvailableModel[];
  currentPage: number;
  onPrevious: () => void;
  onNext: () => void;
  onModelChange: (model: string) => void;
  isChinese: boolean;
  autoFocusSearch?: boolean;
}) {
  return (
    <>
      <div className="mb-1.5 border-b border-faint pb-1.5">
        <div className="flex h-8 items-center gap-1.5 rounded-input bg-surface-2 px-2">
          <Search size={12} className="shrink-0 text-muted" />
          <input
            type="text"
            value={modelQuery}
            onChange={(event) => onModelQuery(event.target.value)}
            placeholder={labels.searchPlaceholder}
            aria-label={labels.searchPlaceholder}
            autoFocus={autoFocusSearch}
            data-autofocus={autoFocusSearch ? "" : undefined}
            className="min-w-0 flex-1 bg-transparent text-xs text-text outline-none placeholder:text-muted"
          />
        </div>
      </div>
      <div className="max-h-[min(320px,calc(100vh-120px))] overflow-y-auto overscroll-contain">
        {groups.length === 0 && <p className="px-2.5 py-4 text-center text-[11px] text-muted">{labels.searchEmpty}</p>}
        {groups.map((group) => (
          <div key={group.provider} role="group" aria-label={group.provider}>
            <div className={GROUP_HEADER_CLASS}>{group.provider}</div>
            {group.models.map((model) => {
              const checked = selectedModel === model.id;
              return (
                <button
                  key={model.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  onClick={() => onModelChange(model.id)}
                  className={MENU_ITEM_CLASS}
                >
                  <span className="min-w-0 flex-1 truncate">{model.model}</span>
                  {checked && <Check size={14} className="shrink-0 text-accent" />}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {visibleModels.length > 50 && (
        <div className="flex items-center justify-between border-t border-border pt-1">
          <button
            type="button"
            role="menuitem"
            disabled={currentPage === 0}
            onClick={onPrevious}
            className={MENU_ITEM_CLASS}
          >
            {isChinese ? "上一页" : "Previous"}
          </button>
          <span className="text-ui-meta text-muted">
            {currentPage * 50 + 1}–{Math.min((currentPage + 1) * 50, visibleModels.length)} / {visibleModels.length}
          </span>
          <button
            type="button"
            role="menuitem"
            disabled={(currentPage + 1) * 50 >= visibleModels.length}
            onClick={onNext}
            className={MENU_ITEM_CLASS}
          >
            {isChinese ? "下一页" : "Next"}
          </button>
        </div>
      )}
    </>
  );
}

function EffortList({
  thinking,
  thinkingLevels,
  isChinese,
  onThinkingChange,
}: {
  thinking: string;
  thinkingLevels: string[];
  isChinese: boolean;
  onThinkingChange: (level: string) => void;
}) {
  return (
    <div className="max-h-[min(320px,calc(100vh-120px))] overflow-y-auto overscroll-contain">
      {thinkingLevels.map((level) => {
        const checked = thinking === level;
        return (
          <button
            key={level}
            type="button"
            role="menuitemradio"
            aria-checked={checked}
            onClick={() => onThinkingChange(level)}
            className={MENU_ITEM_CLASS}
          >
            <span className="min-w-0 flex-1 truncate">{formatThinkingLabel(level, isChinese)}</span>
            {checked && <Check size={14} className="shrink-0 text-accent" />}
          </button>
        );
      })}
    </div>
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
