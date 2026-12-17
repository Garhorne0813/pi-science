import { useEffect, useRef, useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import type { TableData } from "../TablePreview";
import type { CoordinateHub } from "./hub";
import { trace } from "./trace";

export function LinkedTable({
  table,
  hub,
  id,
  column,
  anchorSha256,
}: {
  table: TableData;
  hub: CoordinateHub;
  id: string;
  column: string;
  anchorSha256?: string;
}) {
  const { t } = useTranslation();
  const list = useRef<VirtuosoHandle>(null);
  const [selected, select] = useState<number | null>(null);
  const index = table.columns.indexOf(column);
  const positions = useMemo(
    () => table.rows.map((row) => (/^[1-9]\d*$/.test(row[index] ?? "") ? Number(row[index]) : 0)),
    [table, index],
  );
  const lookup = useMemo(() => {
    const map = new Map<number, number[]>();
    positions.forEach((key, i) => {
      if (!key || !Number.isSafeInteger(key)) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(i);
    });
    return map;
  }, [positions]);
  const valid = index >= 0 && table.columns.lastIndexOf(column) === index;
  useEffect(() => {
    select(null);
    if (!valid || !anchorSha256) {
      hub.report(id, "unverified", {
        key: valid ? "science.reason.noAnchor" : "science.reason.noColumn",
      });
      return () => hub.report(id, undefined);
    }
    return hub.bind(
      id,
      (event) => {
        select(null);
        const rec = (result: string) =>
          trace({ tool: "table", kind: "receive", id, intent: event.intent, keys: [...event.keys], result });
        if (event.intent === "clear") return rec("clear");
        if (event.keys.length !== 1) {
          hub.report(id, "ambiguous", { key: "science.reason.ambiguousMapping" });
          return rec("ambiguous");
        }
        const pos = Number(event.keys[0]),
          rows = lookup.get(pos);
        if (!rows) {
          hub.report(id, "unmapped", {
            key: "science.reason.tableMissing",
            params: { residue: String(event.keys[0]) },
          });
          return rec("unmapped");
        }
        select(pos);
        list.current?.scrollToIndex({ index: rows[0]!, align: "center" });
        hub.report(id, "mapped");
        return rec("mapped");
      },
      anchorSha256,
    );
  }, [id, hub, lookup, valid, anchorSha256]);
  if (!valid)
    return (
      <p role="alert" className="m-2 rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">
        {t("science.column")}
      </p>
    );
  const cells = (values: string[]) =>
    values.map((v, i) => (
      <span className="inline-block w-32 truncate px-2" key={i} title={v}>
        {v}
      </span>
    ));
  return (
    <div
      className="flex h-full min-w-full flex-col text-ui-caption"
      style={{ width: table.columns.length * 128 }}
    >
      {table.truncated && (
        <span role="status" className="px-2 py-1 text-muted">
          {t("science.truncated")}
        </span>
      )}
      <div className="font-semibold">{cells(table.columns)}</div>
      <Virtuoso
        ref={list}
        data={table.rows}
        itemContent={(i, row) => (
          <button
            aria-pressed={selected === (positions[i] || -i - 1)}
            className="w-full border-b border-border py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent hover:bg-surface-hover aria-pressed:bg-accent-soft aria-pressed:text-text"
            onClick={() => {
              const pos = positions[i]!;
              select(pos || -i - 1);
              if (anchorSha256) hub.select(id, pos);
            }}
          >
            {cells(row)}
          </button>
        )}
      />
    </div>
  );
}
