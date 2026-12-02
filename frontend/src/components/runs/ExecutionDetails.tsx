import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Crosshair } from "lucide-react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { ExecutionLog, ExecutionRecord } from "@pi-science/contracts";
import { executionArguments, isActiveExecution, runLogQuery } from "../../lib/runs";
import { executionDuration, executionShortLabel, formatTimestamp } from "./run-formatters";

interface ExecutionDetailsProps {
  run: ExecutionRecord;
  cwd: string;
  onCopy: (text: string) => void;
  onOpenFile: (path: string) => void;
  onLocateFile: (path: string) => void;
  onOpenArtifact: (artifact: ExecutionRecord["artifacts"][number]) => void;
  onAsk: (run: ExecutionRecord, log?: ExecutionLog) => void;
}

const actionClass =
  "inline-flex min-h-8 items-center gap-1.5 rounded-input border border-border bg-surface px-2.5 text-xs text-text hover:bg-surface-hover";
const blockClass =
  "max-h-64 overflow-auto rounded-input border border-border bg-surface px-3 py-2 font-mono text-[13px] leading-relaxed text-text";

export function ExecutionDetails({
  run,
  cwd,
  onCopy,
  onOpenFile,
  onLocateFile,
  onOpenArtifact,
  onAsk,
}: ExecutionDetailsProps) {
  const { t } = useTranslation();
  const logOptions = runLogQuery(cwd, run.execution_id);
  const log = useQuery({
    ...logOptions,
    queryKey: [...logOptions.queryKey, run.ended_at ?? run.status],
    refetchInterval: isActiveExecution(run) ? 5_000 : false,
  });
  const { request, result } = run;
  const args = executionArguments(run);
  const argsText = Object.keys(args).length ? JSON.stringify(args, null, 2) : "";
  const command = request.command
    ?.map((arg) => (/^[\w./:+@%=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(" ");
  const summary = result.output_preview?.trim();
  const stdout = log.data?.stdout ?? result.stdout_preview;
  const stderr = log.data?.stderr ?? result.stderr_preview;
  const sessionId = run.correlation.session_id;
  const toolCallId = run.correlation.tool_call_id;
  const focus = toolCallId ? new URLSearchParams({ focus: `tool-${toolCallId}` }) : undefined;
  const locateHref =
    sessionId && focus
      ? `/workspace/${encodeURIComponent(cwd)}/session/${encodeURIComponent(sessionId)}?${focus}`
      : undefined;

  return (
    <section
      aria-label={t("runs.details")}
      className="min-w-0 space-y-4 border-t border-faint bg-bg/60 p-3 sm:px-5 sm:py-4"
    >
      <header className="space-y-1">
        <h2 className="break-words text-sm font-semibold text-text">{executionShortLabel(run)}</h2>
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
          <span>{t(`runs.status.${run.status}`)}</span>
          <time dateTime={run.created_at}>{formatTimestamp(run.created_at)}</time>
          <span>{executionDuration(run)}</span>
        </p>
      </header>

      {(result.error || result.exit_code != null || (summary && summary !== stdout?.trim())) && (
        <DetailSection title={t("runs.result")}>
          {result.error && (
            <p
              className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-sm text-error-text"
              tabIndex={0}
            >
              {result.error}
            </p>
          )}
          {summary && summary !== stdout?.trim() && (
            <EvidenceBlock title={t("runs.resultPreview")} text={summary} onCopy={onCopy} wrap />
          )}
          {result.exit_code != null && (
            <p className="text-xs text-muted">{t("runs.exitCode", { code: result.exit_code })}</p>
          )}
        </DetailSection>
      )}

      {(request.code || command || request.tool || argsText) && (
        <DetailSection title={t("runs.input")}>
          {request.tool && <p className="break-words text-sm text-text">{request.tool}</p>}
          {request.code_truncated === true && (
            <p className="text-xs text-warn-text">{t("runs.codeTruncated")}</p>
          )}
          {request.code && <EvidenceBlock title={t("runs.code")} text={request.code} onCopy={onCopy} />}
          {command && <EvidenceBlock title={t("runs.command")} text={command} onCopy={onCopy} />}
          {argsText && <EvidenceBlock title={t("runs.parameters")} text={argsText} wrap />}
        </DetailSection>
      )}

      {(log.isPending || log.isError || log.data?.complete === false || stdout || stderr) && (
        <DetailSection title={t("runs.log")}>
          {log.isPending && (
            <p role="status" className="text-xs text-muted">
              {t("common.loading")}
            </p>
          )}
          {log.isError && (
            <p role="alert" className="text-xs text-error-text">
              {t("runs.logError")}
            </p>
          )}
          {(log.data?.complete === false || (!log.data && (stdout || stderr))) && (
            <p className="text-xs text-muted">{t("runs.logPreview")}</p>
          )}
          {stderr && <EvidenceBlock title="stderr" text={stderr} onCopy={onCopy} />}
          {stdout && <EvidenceBlock title="stdout" text={stdout} onCopy={onCopy} />}
        </DetailSection>
      )}

      <FileList
        title={t("runs.filesRead")}
        files={run.files.read}
        onOpen={onOpenFile}
        onLocate={onLocateFile}
      />
      <FileList
        title={t("runs.filesWritten")}
        files={run.files.written}
        onOpen={onOpenFile}
        onLocate={onLocateFile}
      />
      {run.artifacts.length > 0 && (
        <DetailSection title={t("runs.artifacts")}>
          <div className="flex flex-wrap gap-2">
            {run.artifacts.map((artifact) => (
              <button
                type="button"
                key={`${artifact.artifact_id}:${artifact.version}:${artifact.relation}`}
                onClick={() => onOpenArtifact(artifact)}
                className={`${actionClass} max-w-full text-left`}
              >
                <span className="min-w-0 break-all">
                  {artifact.artifact_id} · v{artifact.version} · {t(`runs.artifact.${artifact.relation}`)}
                </span>
                <ArrowUpRight size={13} aria-hidden="true" className="shrink-0" />
              </button>
            ))}
          </div>
        </DetailSection>
      )}

      <details className="rounded-input border border-border px-3 py-2">
        <summary className="cursor-pointer text-sm font-medium text-text">
          {t("runs.advancedEvidence")}
        </summary>
        <div className="mt-3 space-y-3">
          <EvidenceBlock
            title={t("runs.rawRecord")}
            text={JSON.stringify(run, null, 2)}
            onCopy={onCopy}
            wrap
          />
        </div>
      </details>

      {(locateHref || sessionId) && (
        <div className="flex flex-wrap gap-2">
          {locateHref && (
            <Link to={locateHref} className={actionClass}>
              {t("runs.locateExecution")}
            </Link>
          )}
          {sessionId && (
            <button type="button" className={actionClass} onClick={() => onAsk(run, log.data)}>
              {t("runs.askAgent")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function FileList({
  title,
  files,
  onOpen,
  onLocate,
}: {
  title: string;
  files: ExecutionRecord["files"]["read"];
  onOpen: (path: string) => void;
  onLocate: (path: string) => void;
}) {
  const { t } = useTranslation();
  if (!files.length) return null;
  return (
    <DetailSection title={title}>
      <ul className="divide-y divide-faint rounded-input border border-border">
        {files.map((file) => (
          <li key={`${file.path}:${file.detection}`} className="flex min-w-0 items-center gap-2 px-2">
            <button
              type="button"
              onClick={() => onOpen(file.path)}
              className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-1 py-1.5 text-left text-xs text-text hover:text-accent"
            >
              <span className="min-w-0 break-all font-mono">{file.path}</span>
              <ArrowUpRight size={13} aria-hidden="true" className="shrink-0" />
            </button>
            <button
              type="button"
              onClick={() => onLocate(file.path)}
              aria-label={t("files.revealInTree")}
              title={t("files.revealInTree")}
              className="rounded-small p-2 text-muted hover:bg-surface-hover hover:text-accent"
            >
              <Crosshair size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </DetailSection>
  );
}

function EvidenceBlock({
  title,
  text,
  onCopy,
  wrap,
}: {
  title: string;
  text: string;
  onCopy?: (text: string) => void;
  wrap?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted">{title}</p>
        {onCopy && (
          <button
            type="button"
            className={actionClass}
            onClick={() => onCopy(text)}
            aria-label={t("runs.copyField", { field: title })}
          >
            {t("conversation.copy")}
          </button>
        )}
      </div>
      <pre
        tabIndex={0}
        aria-label={title}
        className={`${blockClass} ${wrap ? "whitespace-pre-wrap break-words" : ""}`}
      >
        {text}
      </pre>
    </div>
  );
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="text-xs font-semibold text-muted">{title}</h3>
      {children}
    </section>
  );
}
