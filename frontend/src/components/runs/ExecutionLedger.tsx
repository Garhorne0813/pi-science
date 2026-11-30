import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Popover } from "@astryxdesign/core/Popover";
import {
  Table,
  pixel,
  proportional,
  useTableColumnSettings,
  useTableColumnSettingsState,
  useTableRowExpansion,
  useTableSelection,
  useTableSelectionState,
  useTableSortable,
  useTableSortableState,
  type ColumnSettingsOption,
  type TableColumn,
  type TablePlugin,
  type TableSortState,
  type UseTableColumnSettingsConfig,
  type UseTableSortableConfig,
} from "@astryxdesign/core/Table";
import { Columns3 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ExecutionRecord } from "@pi-science/contracts";
import { cn } from "../../lib/ui";
import { holdPopoverInvoker } from "../ui/popover-press";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon";
import {
  executionDuration,
  executionError,
  executionLabel,
  executionPreview,
  executionShortLabel,
  formatTimestamp,
  isProblemExecution,
  outputCount,
} from "./run-formatters";

export interface ExecutionLedgerProps {
  runs: ExecutionRecord[];
  selectedId: string | null;
  onSelect: (executionId: string) => void;
  groupBySession?: boolean;
  sessionTitles?: Record<string, string>;
  showSession?: boolean;
}

type LedgerColumnKey = "execution" | "kind" | "status" | "started" | "session" | "duration";
type LedgerRowRecord = ExecutionRecord & Record<string, unknown>;

const DEFAULT_LEDGER_COLUMNS: LedgerColumnKey[] = ["execution", "duration"];

function executionSummaryText(run: ExecutionRecord): string | undefined {
  return isProblemExecution(run)
    ? executionError(run) || run.result.output_preview || run.result.stdout_preview
    : run.result.output_preview || run.result.stdout_preview || run.result.stderr_preview;
}

function durationMs(run: ExecutionRecord): number {
  if (!run.ended_at && (run.status === "pending" || run.status === "running")) return Number.POSITIVE_INFINITY;
  const start = Date.parse(run.started_at ?? run.created_at);
  const end = run.ended_at ? Date.parse(run.ended_at) : Number.NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return -1;
  return end - start;
}

function LedgerTable({
  runs,
  columns,
  selectedId,
  sortConfig,
  columnSettingsConfig,
  selectedKeys,
  setSelectedKeys,
  expandedKeys,
  onToggleExpand,
  sessionTitles,
}: {
  runs: LedgerRowRecord[];
  columns: TableColumn<LedgerRowRecord>[];
  selectedId: string | null;
  sortConfig: UseTableSortableConfig<LedgerColumnKey>;
  columnSettingsConfig: UseTableColumnSettingsConfig<LedgerColumnKey>;
  selectedKeys: Set<string>;
  setSelectedKeys: Dispatch<SetStateAction<Set<string>>>;
  expandedKeys: Set<string>;
  onToggleExpand: (key: string) => void;
  sessionTitles: Record<string, string>;
}) {
  const { t } = useTranslation();
  const sortPlugin = useTableSortable<LedgerRowRecord, LedgerColumnKey>(sortConfig);
  const columnSettingsPlugin = useTableColumnSettings<LedgerRowRecord, LedgerColumnKey>(columnSettingsConfig);
  const { selectionConfig } = useTableSelectionState<LedgerRowRecord>({
    data: runs,
    idKey: "execution_id",
    selectedKeys,
    setSelectedKeys,
  });
  const selectionPlugin = useTableSelection<LedgerRowRecord>({
    ...selectionConfig,
    hasRowHighlight: false,
    getRowLabel: (run) => run.execution_id,
  });
  const expansionPlugin = useTableRowExpansion<LedgerRowRecord>({
    expandedKeys,
    onToggle: onToggleExpand,
    getRowKey: (run) => run.execution_id,
    getRowLabel: (run) => run.execution_id,
    renderExpanded: (run) => {
      const summary = executionSummaryText(run);
      const sessionId = run.correlation.session_id;
      const outputs = outputCount(run);
      return (
        <div className="space-y-1.5 py-1 text-xs text-muted">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              <strong className="font-medium text-text">{t("runs.field.producer")}:</strong> {run.producer}
            </span>
            <span>
              <strong className="font-medium text-text">{t("runs.field.surface")}:</strong>{" "}
              {t(`runs.surface.${run.surface}`, { defaultValue: run.surface })}
            </span>
            {sessionId && (
              <span>
                <strong className="font-medium text-text">{t("runs.column.session")}:</strong>{" "}
                {sessionTitles[sessionId] || sessionId}
              </span>
            )}
            {outputs > 0 && <span>{t("runs.outputCount", { count: outputs })}</span>}
          </div>
          {summary && (
            <p className={cn("whitespace-pre-wrap break-all font-mono text-[11px]", isProblemExecution(run) && "text-error-text")}>
              {executionPreview(summary, 240)}
            </p>
          )}
        </div>
      );
    },
  });
  const rowHighlightPlugin = useMemo<TablePlugin<LedgerRowRecord>>(
    () => ({
      transformBodyRow(props, item) {
        const isSelected = item.execution_id === selectedId;
        return {
          ...props,
          htmlProps: {
            ...props.htmlProps,
            className: cn(props.htmlProps.className, "runs-ledger-row", isSelected && "runs-ledger-row-selected"),
          },
        };
      },
    }),
    [selectedId],
  );

  return (
    <Table<LedgerRowRecord>
      data={runs}
      columns={columns}
      idKey="execution_id"
      density="compact"
      dividers="rows"
      verticalAlign="top"
      hasHover
      plugins={{
        columnSettings: columnSettingsPlugin,
        sort: sortPlugin,
        selection: selectionPlugin,
        expansion: expansionPlugin,
        highlight: rowHighlightPlugin,
      }}
    />
  );
}

export function ExecutionLedger({
  runs,
  selectedId,
  onSelect,
  groupBySession,
  sessionTitles = {},
  showSession = true,
}: ExecutionLedgerProps) {
  const { t } = useTranslation();
  const [sort, setSort] = useState<TableSortState<LedgerColumnKey>>([]);
  const [activeColumnKeys, setActiveColumnKeys] = useState<LedgerColumnKey[]>(DEFAULT_LEDGER_COLUMNS);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [columnsOpen, setColumnsOpen] = useState(false);
  const openedByPointerDownRef = useRef(false);
  const columnsCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => columnsCleanupRef.current?.(), []);

  const typedRuns = runs as LedgerRowRecord[];
  const showSessionOption = showSession && !groupBySession;

  const columnOptions = useMemo<ColumnSettingsOption<LedgerColumnKey>[]>(() => {
    const base: ColumnSettingsOption<LedgerColumnKey>[] = [
      { key: "execution", label: t("runs.column.execution"), isAlwaysVisible: true },
      { key: "kind", label: t("runs.column.kind") },
      { key: "status", label: t("runs.column.status") },
      { key: "started", label: t("runs.column.started") },
    ];
    if (showSessionOption) {
      base.push({ key: "session", label: t("runs.column.session") });
    }
    base.push({ key: "duration", label: t("runs.column.duration") });
    return base;
  }, [showSessionOption, t]);

  const effectiveActiveKeys = useMemo(
    () => (showSessionOption ? activeColumnKeys : activeColumnKeys.filter((key) => key !== "session")),
    [activeColumnKeys, showSessionOption],
  );

  const columnState = useTableColumnSettingsState<LedgerColumnKey>({
    columns: columnOptions,
    activeColumnKeys: effectiveActiveKeys,
    defaultColumnKeys: DEFAULT_LEDGER_COLUMNS,
    onChangeActiveColumnKeys: (keys) => setActiveColumnKeys([...keys]),
  });

  const isSessionColumnVisible = effectiveActiveKeys.includes("session");
  const isKindColumnVisible = effectiveActiveKeys.includes("kind");
  const isStatusColumnVisible = effectiveActiveKeys.includes("status");
  const isStartedColumnVisible = effectiveActiveKeys.includes("started");

  const { sortedData, sortConfig } = useTableSortableState<LedgerRowRecord, LedgerColumnKey>({
    data: typedRuns,
    sort,
    onSortChange: setSort,
    comparators: {
      execution: (a, b) => executionShortLabel(a).localeCompare(executionShortLabel(b)),
      kind: (a, b) => t(`runs.kind.${a.kind}`).localeCompare(t(`runs.kind.${b.kind}`)),
      status: (a, b) => t(`runs.status.${a.status}`).localeCompare(t(`runs.status.${b.status}`)),
      started: (a, b) => Date.parse(a.started_at ?? a.created_at) - Date.parse(b.started_at ?? b.created_at),
      duration: (a, b) => durationMs(a) - durationMs(b),
    },
  });

  const { selectionState } = useTableSelectionState<LedgerRowRecord>({
    data: typedRuns,
    idKey: "execution_id",
    selectedKeys,
    setSelectedKeys,
  });

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const allColumns = useMemo<TableColumn<LedgerRowRecord>[]>(
    () => [
      {
        key: "execution",
        header: t("runs.execution"),
        sortable: true,
        width: proportional(1, { minWidth: 160 }),
        renderCell: (run) => {
          const outputs = outputCount(run);
          const label = executionShortLabel(run);
          const source = executionPreview(executionLabel(run));
          const summary = executionSummaryText(run);
          const selected = run.execution_id === selectedId;
          const sessionTitle = sessionTitles[run.correlation.session_id || ""];
          return (
            <button
              type="button"
              onClick={() => onSelect(run.execution_id)}
              aria-current={selected ? "true" : undefined}
              className="flex w-full min-w-0 flex-col items-start rounded-small text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <span className="flex w-full min-w-0 items-center gap-2">
                <ExecutionStatusIcon status={run.status} />
                <span title={source} className="min-w-0 flex-1 truncate text-[13px] font-medium text-text">
                  {label}
                </span>
                {label !== source && <span className="sr-only">{source}</span>}
              </span>
              <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 pl-5 text-ui-caption tabular-nums text-muted">
                {run.request.source === "chat" && <span className="text-accent">{t("runs.source.chat")}</span>}
                {!isKindColumnVisible && <span>{t(`runs.kind.${run.kind}`)}</span>}
                {!isStartedColumnVisible && <span>{formatTimestamp(run.started_at ?? run.created_at)}</span>}
                {!isStatusColumnVisible && (
                  isProblemExecution(run) ? (
                    <span>{t(`runs.status.${run.status}`)}</span>
                  ) : (
                    <span className="sr-only">{t(`runs.status.${run.status}`)}</span>
                  )
                )}
                {outputs > 0 && <span>{t("runs.outputCount", { count: outputs })}</span>}
              </span>
              {showSessionOption && !isSessionColumnVisible && (
                <span title={run.correlation.session_id} className="mt-1 block max-w-full truncate pl-5 text-xs text-muted">
                  {sessionTitle || run.correlation.session_id || t("runs.unassociated")}
                </span>
              )}
              {summary && (
                <span className={cn("mt-1 line-clamp-2 whitespace-pre-wrap break-all pl-5 text-xs", isProblemExecution(run) ? "text-error-text" : "text-muted")}>
                  {executionPreview(summary, 240)}
                </span>
              )}
            </button>
          );
        },
      },
      {
        key: "kind",
        header: t("runs.column.kind"),
        sortable: true,
        width: pixel(104),
        renderCell: (run) => <span className="text-xs text-muted">{t(`runs.kind.${run.kind}`)}</span>,
      },
      {
        key: "status",
        header: t("runs.column.status"),
        sortable: true,
        width: pixel(96),
        renderCell: (run) => (
          <span className={cn("inline-flex items-center gap-1.5 text-xs", isProblemExecution(run) ? "text-error-text" : "text-muted")}>
            <ExecutionStatusIcon status={run.status} />
            <span>{t(`runs.status.${run.status}`)}</span>
          </span>
        ),
      },
      {
        key: "started",
        header: t("runs.column.started"),
        sortable: true,
        width: pixel(120),
        renderCell: (run) => <span className="text-xs tabular-nums text-muted">{formatTimestamp(run.started_at ?? run.created_at)}</span>,
      },
      ...(showSessionOption
        ? [
            {
              key: "session",
              header: t("runs.column.session"),
              width: pixel(120),
              renderCell: (run: LedgerRowRecord) => (
                <span title={run.correlation.session_id} className="block truncate text-xs text-muted">
                  {sessionTitles[run.correlation.session_id || ""] || run.correlation.session_id || t("runs.unassociated")}
                </span>
              ),
            } satisfies TableColumn<LedgerRowRecord>,
          ]
        : []),
      {
        key: "duration",
        header: t("runs.duration"),
        align: "end",
        sortable: true,
        width: pixel(76),
        renderCell: (run) => (
          <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted">
            {executionDuration(run, "")}
          </span>
        ),
      },
    ],
    [
      isKindColumnVisible,
      isSessionColumnVisible,
      isStartedColumnVisible,
      isStatusColumnVisible,
      onSelect,
      selectedId,
      sessionTitles,
      showSessionOption,
      t,
    ],
  );

  const groups = groupBySession
    ? [...new Set(sortedData.map((run) => run.correlation.session_id ?? ""))].map((id) => ({
        id,
        runs: sortedData.filter((run) => (run.correlation.session_id ?? "") === id),
      }))
    : [{ id: "", runs: sortedData }];

  const handleColumnsOpenChange = (next: boolean) => {
    setColumnsOpen(next);
    if (!next) {
      openedByPointerDownRef.current = false;
      columnsCleanupRef.current?.();
      columnsCleanupRef.current = null;
    }
  };

  return (
    <section aria-label={t("runs.ledger")} className="runs-ledger-pane min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5">
        <div className="flex items-center gap-2 text-xs text-muted">
          {selectionState.hasSelection && (
            <>
              <span className="font-medium text-text">{t("runs.selectedCount", { count: selectionState.selectedCount })}</span>
              <Button
                variant="ghost"
                size="sm"
                label={t("runs.clearSelection")}
                onClick={selectionState.clearSelection}
              />
            </>
          )}
        </div>
        <Popover
          label={t("runs.columnsSettings")}
          isOpen={columnsOpen}
          onOpenChange={handleColumnsOpenChange}
          placement="below"
          alignment="end"
          padding={0}
          hasAutoFocus
          hasCloseButton={false}
          className="z-[120] border-0 bg-transparent shadow-none"
          content={
            columnsOpen ? (
              <div className="ui-popover min-w-44 space-y-2 rounded-card p-3 text-xs text-text">
                <p className="font-medium text-muted">{t("runs.columnsSettings")}</p>
                <div className="space-y-1.5">
                  {columnOptions.map((option) => (
                    <label key={option.key} className="flex cursor-pointer items-center gap-2 select-none">
                      <input
                        type="checkbox"
                        checked={columnState.isColumnActive(option.key)}
                        disabled={!columnState.isColumnToggleable(option.key)}
                        onChange={() => columnState.toggleColumn(option.key)}
                      />
                      <span className={cn(option.isAlwaysVisible && "text-muted")}>{option.label}</span>
                    </label>
                  ))}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  label={t("runs.resetColumns")}
                  onClick={() => columnState.resetToDefault()}
                />
              </div>
            ) : null
          }
        >
          {(triggerProps) => (
            <button
              ref={triggerProps.ref}
              type="button"
              aria-haspopup={triggerProps["aria-haspopup"]}
              aria-expanded={triggerProps["aria-expanded"]}
              aria-controls={triggerProps["aria-controls"]}
              onPointerDown={(event) => {
                if (columnsOpen || event.button !== 0 || event.ctrlKey) return;
                columnsCleanupRef.current?.();
                openedByPointerDownRef.current = true;
                columnsCleanupRef.current = holdPopoverInvoker(event.currentTarget, triggerProps["aria-controls"]);
                handleColumnsOpenChange(true);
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
                if (openedByPointerDownRef.current) {
                  openedByPointerDownRef.current = false;
                  return;
                }
                triggerProps.onClick(event);
              }}
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-small px-2 text-xs text-muted transition-colors hover:bg-surface-hover hover:text-text"
            >
              <Columns3 size={13} aria-hidden="true" />
              {t("runs.columns")}
            </button>
          )}
        </Popover>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {groups.map((group) => (
          <div key={group.id}>
            {groupBySession && (
              <h3 className="break-all bg-surface-2 px-3 py-2 text-xs text-muted">
                {sessionTitles[group.id] || group.id || t("runs.unassociated")}
              </h3>
            )}
            <LedgerTable
              runs={group.runs}
              columns={allColumns}
              selectedId={selectedId}
              sortConfig={sortConfig}
              columnSettingsConfig={columnState.columnSettingsConfig}
              selectedKeys={selectedKeys}
              setSelectedKeys={setSelectedKeys}
              expandedKeys={expandedKeys}
              onToggleExpand={toggleExpand}
              sessionTitles={sessionTitles}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
