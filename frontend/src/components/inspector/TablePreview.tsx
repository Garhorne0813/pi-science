import { useCallback, useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import {
  Table,
  pixel,
  proportional,
  useTableColumnResize,
  useTableColumnsVirtualization,
  useTableRowsVirtualization,
  useTableSortable,
  useTableSortableState,
  type TableColumn,
  type TablePlugin,
  type TableSortComparator,
} from "@astryxdesign/core/Table";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/ui";
import {
  compareParsedNumericTableCellValues,
  isNumericTableColumn,
  parseNumericTableCellValue,
  type ParsedNumericTableCellValue,
} from "./table-values";

// Shared tabular preview: first row of data is the header (csv and xlsx alike).
export interface TableData {
  columns: string[];
  rows: string[][];
  truncated: boolean;
}

type TableRowRecord = Record<string, string> & { __rowId: string };

export function TablePreview({ table }: { table: TableData }) {
  const { t } = useTranslation();
  const [filterQuery, setFilterQuery] = useState("");
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});

  const numeric = useMemo(
    () =>
      table.columns.map((_, index) => isNumericTableColumn(table.rows.map((row) => row[index]))),
    [table.columns, table.rows],
  );

  const columnKeys = useMemo(() => table.columns.map((_, index) => `c${index}`), [table.columns]);

  const rowRecords = useMemo<TableRowRecord[]>(
    () =>
      table.rows.map((row, rowIndex) => {
        const record: TableRowRecord = { __rowId: `row-${rowIndex}` };
        for (let colIndex = 0; colIndex < columnKeys.length; colIndex += 1) {
          record[columnKeys[colIndex]!] = row[colIndex] ?? "";
        }
        return record;
      }),
    [columnKeys, table.rows],
  );

  const normalizedFilter = filterQuery.trim().toLowerCase();
  const filteredRecords = useMemo(() => {
    if (!normalizedFilter) return rowRecords;
    return rowRecords.filter((record) =>
      columnKeys.some((key) => record[key]?.toLowerCase().includes(normalizedFilter)),
    );
  }, [columnKeys, normalizedFilter, rowRecords]);

  // Lazily parse and cache exact decimal sort keys per numeric column on first
  // sort access so wide scientific matrices pay zero upfront O(R*C) parse cost
  // at mount while still avoiding repeated regex parsing across comparisons.
  const numericKeyCaches = useMemo(
    () => ({
      records: rowRecords,
      byColumn: new Map<string, WeakMap<TableRowRecord, ParsedNumericTableCellValue>>(),
    }),
    [rowRecords],
  );

  const getParsedNumericCell = useCallback(
    (key: string, record: TableRowRecord): ParsedNumericTableCellValue => {
      let colCache = numericKeyCaches.byColumn.get(key);
      if (!colCache) {
        colCache = new WeakMap<TableRowRecord, ParsedNumericTableCellValue>();
        numericKeyCaches.byColumn.set(key, colCache);
      }
      if (colCache.has(record)) {
        return colCache.get(record) ?? null;
      }
      const parsed = parseNumericTableCellValue(record[key]);
      colCache.set(record, parsed);
      return parsed;
    },
    [numericKeyCaches],
  );

  const comparators = useMemo(() => {
    const map: Record<string, TableSortComparator<TableRowRecord>> = {};
    for (let index = 0; index < columnKeys.length; index += 1) {
      if (!numeric[index]) continue;
      const key = columnKeys[index]!;
      map[key] = (a, b) =>
        compareParsedNumericTableCellValues(
          getParsedNumericCell(key, a),
          getParsedNumericCell(key, b),
        );
    }
    return map;
  }, [columnKeys, getParsedNumericCell, numeric]);

  const { sortedData, sort, sortConfig } = useTableSortableState<TableRowRecord>({
    data: filteredRecords,
    comparators,
  });
  const sortPlugin = useTableSortable<TableRowRecord>(sortConfig);

  // Missing values (empty cells, NA, NaN, Inf) stay at the bottom in both
  // directions instead of flipping to the top when the sort is descending.
  const activeSortKey = sort[0]?.sortKey;
  const displayRows = useMemo(() => {
    if (!activeSortKey) return sortedData;
    const columnIndex = columnKeys.indexOf(activeSortKey);
    if (columnIndex < 0) return sortedData;
    const isNumeric = numeric[columnIndex] ?? false;
    const present: TableRowRecord[] = [];
    const missing: TableRowRecord[] = [];
    for (const record of sortedData) {
      const raw = record[activeSortKey];
      const isMissing = isNumeric
        ? !getParsedNumericCell(activeSortKey, record)
        : (raw ?? "").trim() === "";
      (isMissing ? missing : present).push(record);
    }
    return missing.length > 0 ? [...present, ...missing] : sortedData;
  }, [activeSortKey, columnKeys, getParsedNumericCell, numeric, sortedData]);

  const columns = useMemo<TableColumn<TableRowRecord>[]>(
    () =>
      table.columns.map((header, index) => {
        const key = columnKeys[index]!;
        const resizedWidth = columnWidths[key];
        return {
          key,
          header: header || String(index + 1),
          align: numeric[index] ? "end" : "start",
          sortable: true,
          resizable: true,
          width: resizedWidth != null ? pixel(resizedWidth) : proportional(1, { minWidth: 88 }),
        };
      }),
    [columnKeys, columnWidths, numeric, table.columns],
  );

  const resizePlugin = useTableColumnResize<TableRowRecord>({
    columnWidths,
    onColumnResizeEnd: (updates) => setColumnWidths((prev) => ({ ...prev, ...updates })),
    minWidth: 72,
    columns: columns as TableColumn<Record<string, unknown>>[],
  });

  const alignClassPlugin = useMemo<TablePlugin<TableRowRecord>>(
    () => ({
      rowModel: "flat",
      transformHeaderCell(props, col) {
        const isNumeric = col.align === "end";
        return {
          ...props,
          htmlProps: {
            ...props.htmlProps,
            className: cn(props.htmlProps.className, isNumeric ? "text-right" : "text-left"),
          },
        };
      },
      transformBodyCell(props, col) {
        const isNumeric = col.align === "end";
        return {
          ...props,
          htmlProps: {
            ...props.htmlProps,
            className: cn(
              props.htmlProps.className,
              isNumeric ? "text-right font-mono tabular-nums" : "text-left",
            ),
          },
        };
      },
    }),
    [],
  );

  const rowsVirtualization = useTableRowsVirtualization({ rowHeight: 34, initialViewportHeight: 480 });
  const columnsVirtualization = useTableColumnsVirtualization({ initialViewportWidth: 800 });
  const shouldVirtualize = displayRows.length > 60 || columns.length > 16;
  const plugins = useMemo(
    () => ({
      sort: sortPlugin,
      resize: resizePlugin,
      align: alignClassPlugin,
    }),
    [sortPlugin, resizePlugin, alignClassPlugin],
  );
  const virtualization = useMemo(
    () => (shouldVirtualize ? [rowsVirtualization, columnsVirtualization] : undefined),
    [shouldVirtualize, rowsVirtualization, columnsVirtualization],
  );

  return (
    <div className={cn("flex min-w-full flex-col bg-surface", shouldVirtualize ? "h-full min-h-0" : "min-h-full")}>
      {table.rows.length > 0 && (
        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2/90 px-3 py-1.5 backdrop-blur-sm">
          <label className="relative flex min-w-0 flex-[1_1_180px] max-w-xs items-center">
            <Search size={13} aria-hidden="true" className="pointer-events-none absolute left-2.5 text-muted" />
            <input
              type="search"
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              aria-label={t("table.filterPlaceholder")}
              placeholder={t("table.filterPlaceholder")}
              className="h-7 w-full rounded-small border border-border bg-surface pl-7 pr-7 text-ui-caption text-text outline-none transition-colors placeholder:text-muted/70 focus:border-accent"
            />
            {filterQuery && (
              <button
                type="button"
                aria-label={t("table.clearFilter")}
                onClick={() => setFilterQuery("")}
                className="absolute right-1.5 flex h-5 w-5 items-center justify-center rounded text-muted hover:bg-surface-hover hover:text-text"
              >
                <X size={12} />
              </button>
            )}
          </label>
          {normalizedFilter && (
            <span className="text-ui-meta tabular-nums text-muted" aria-live="polite">
              {t("table.filteredRows", { matched: displayRows.length, total: rowRecords.length })}
            </span>
          )}
        </div>
      )}
      {displayRows.length === 0 && normalizedFilter ? (
        <div className="px-4 py-8 text-center text-ui-caption text-muted">{t("table.noMatchingRows")}</div>
      ) : (
        <div className={cn("min-w-full flex-1", shouldVirtualize && "min-h-0 h-[480px] overflow-hidden")}>
          <Table<TableRowRecord>
            data={displayRows}
            columns={columns}
            idKey="__rowId"
            className="w-max min-w-full"
            density="compact"
            dividers="rows"
            textOverflow="truncate"
            hasHover
            plugins={plugins}
            virtualization={virtualization}
          />
        </div>
      )}
      {table.truncated && (
        <div role="status" className="sticky bottom-0 z-10 border-t border-border bg-surface-2 px-3 py-2 text-ui-caption text-muted">
          {t("table.showingFirstRows", { count: table.rows.length })}
        </div>
      )}
    </div>
  );
}
