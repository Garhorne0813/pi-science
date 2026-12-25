import { useTranslation } from "react-i18next";
import type { WorkbenchQuoteSummaryData } from "../../lib/conversation/workbench-quote";

/** Compact human-readable summary of a pinned workbench residue quote. The
 *  model still receives the full JSON payload; `expanded` reveals it verbatim. */
export function WorkbenchQuoteSummary({ summary, expanded = false }: { summary: WorkbenchQuoteSummaryData; expanded?: boolean }) {
  const { t } = useTranslation();
  const fileName = summary.sourcePath.split("/").pop() || summary.sourcePath;
  return (
    <div className="min-w-0 text-left">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-mono text-[11px] font-semibold text-text">
          {summary.residueName ? `${summary.residueName} ` : ""}{summary.authSeq}{summary.insCode}
        </span>
        <span className="text-[10px] text-muted">{t("science.chainOption", { chain: summary.chain })}</span>
        {summary.referencePosition != null && (
          <span className="text-[10px] text-muted">
            {t("science.numbering.shortReference", { residue: summary.referencePosition })}
          </span>
        )}
      </div>
      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-muted">
        <span className="min-w-0 truncate font-mono" title={summary.sourcePath}>{fileName}</span>
        <span className="shrink-0 font-mono tabular-nums">v{summary.revision}</span>
        {summary.sourceSha256 && (
          <span className="shrink-0 font-mono" title={summary.sourceSha256}>· {summary.sourceSha256.slice(0, 8)}</span>
        )}
        {summary.inputCount > 1 && (
          <span className="shrink-0">· {t("science.quoteInputs", { n: summary.inputCount })}</span>
        )}
      </div>
      {expanded && (
        <pre className="mb-0 ml-0 mr-0 mt-1.5 max-h-48 overflow-auto rounded-input border border-faint bg-surface-inset p-2 font-mono text-[10px] leading-relaxed text-muted whitespace-pre">
          {summary.raw}
        </pre>
      )}
    </div>
  );
}
