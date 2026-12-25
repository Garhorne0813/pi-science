import { Suspense, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { parseTableFile, canChart } from "@/lib/shared";
import { getLoadedTablePreview, LazyTablePreview } from "./table-preview-loader";
import { TableChart } from "./TableChart";
import { ToggleBtn } from "./ToggleBtn";
/** Tabular file preview with a Table ↔ Chart toggle. The Chart tab appears only
 *  when the data has a numeric column to plot (P1-5 native chart surface). */
import type { ViewerProps } from "./science/ViewerHost";
import { LinkedTable } from "./science/LinkedTable";
export function TableView({
  filename,
  text,
  hub,
  column,
  id,
  anchorSha256,
}: ViewerProps & { text: string }) {
  const { t } = useTranslation();
  const table = useMemo(() => parseTableFile(filename, text), [filename, text]);
  useEffect(() => {
    if (!hub || !id) return;
    hub.describeTable(id, table.columns.filter((column, index, all) => all.indexOf(column) === index && all.lastIndexOf(column) === index));
    return () => hub.describeTable(id);
  }, [table, hub, id]);
  const [view, setView] = useState<"table" | "chart">("table");
  const chartable = canChart(table);
  // Lock the component reference for this TableView instance inside a stable
  // `<Suspense>` tree: preloaded opens render synchronously without hitting
  // React 19's 300ms fallback throttle, while a cold open that started via
  // LazyTablePreview never swaps component types or remounts on parent updates.
  const [TablePreviewComponent] = useState(() => getLoadedTablePreview() ?? LazyTablePreview);
  return (
    <div className="flex h-full flex-col">
      {chartable && (
        <div className="flex items-center gap-1 border-b border-border px-3 py-1.5">
          {/* eslint-disable-next-line i18next/no-literal-string -- "table" is an internal view id, not display text (the visible label is t("filePreview.tableView.table")) */}
          <ToggleBtn active={view === "table"} onClick={() => setView("table")}>
            {t("filePreview.tableView.table")}
          </ToggleBtn>
          {/* eslint-disable-next-line i18next/no-literal-string -- "chart" is an internal view id, not display text (the visible label is t("filePreview.tableView.chart")) */}
          <ToggleBtn active={view === "chart"} onClick={() => setView("chart")}>
            {t("filePreview.tableView.chart")}
          </ToggleBtn>
        </div>
      )}
      <div data-testid="table-preview-scroller" className="min-h-0 flex-1 overflow-auto">
        {hub && column && id && view === "table" ? (
          <LinkedTable
            anchorSha256={anchorSha256}
            table={table}
            hub={hub}
            column={column}
            id={id}
          />
        ) : view === "chart" && chartable ? (
          <TableChart table={table} />
        ) : (
          <Suspense fallback={null}>
            <TablePreviewComponent table={table} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
