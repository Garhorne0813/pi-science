import type { ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Crosshair } from "lucide-react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { ExecutionLog, ExecutionRecord } from "@pi-science/contracts";
import { Button } from "../ui/controls";
import { IconButton } from "../ui/Icon";
import { cancelBackgroundNotebook, cancelRunJob, executionArguments, isActiveExecution, runLogQuery } from "../../lib/runs";
import { executionDuration, executionShortLabel, formatTimestamp } from "./run-formatters";

interface ExecutionDetailsProps {
  run: ExecutionRecord;
  cwd: string;
  inCard?: boolean;
  onCopy: (text: string) => void;
  onOpenFile: (path: string) => void;
  onLocateFile: (path: string) => void;
  onOpenArtifact: (artifact: ExecutionRecord["artifacts"][number]) => void;
  onAsk: (run: ExecutionRecord, log?: ExecutionLog) => void;
}

const blockClass =
  "max-h-64 overflow-auto rounded-input border border-faint bg-surface-inset px-3 py-2 font-mono text-[13px] leading-relaxed text-text";

export function ExecutionDetails({
  run,
  cwd,
  inCard = false,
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
  const jobId = run.kind === "job" ? run.correlation.job_id : undefined;
  const { request, result } = run;
  const cancellableNotebook = request.tool === "notebook_run" && request.background === true;
  const notebookProgress = cancellableNotebook && result.progress && typeof result.progress === "object"
    ? result.progress as { current?: number; total?: number }
    : undefined;
  const cancellableBash = jobId && request.tool === "bash";
  const cancellation = useMutation({
    mutationFn: () => cancellableBash
      ? cancelRunJob(cwd, jobId)
      : cancelBackgroundNotebook(cwd, run.execution_id),
  });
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
      className={
        inCard
          ? "min-w-0 space-y-4 border-t border-faint bg-surface-2 p-4"
          : "min-w-0 space-y-4 rounded-card border border-border bg-surface-2 p-4"
      }
    >
      {!inCard && (
        <header className="space-y-1">
          <h2 className="break-words text-ui-body font-semibold text-text">{executionShortLabel(run)}</h2>
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-ui-caption text-muted">
            <span>{t(`runs.status.${run.status}`)}</span>
            <time dateTime={run.created_at}>{formatTimestamp(run.created_at)}</time>
            <span>{executionDuration(run)}</span>
          </p>
        </header>
      )}

      {typeof notebookProgress?.current === "number" && typeof notebookProgress.total === "number" && (
        <p className="text-ui-caption text-muted">
          {t("runs.notebookProgress", { current: notebookProgress.current, total: notebookProgress.total })}
        </p>
      )}

      {(cancellableBash || cancellableNotebook) && isActiveExecution(run) && (
        <div className="space-y-1">
          <Button type="button" disabled={cancellation.isPending} onClick={() => cancellation.mutate()}>
            {t("runs.cancelExecution")}
          </Button>
          {cancellation.isError && <p role="alert" className="text-ui-caption text-error-text">{cancellation.error.message}</p>}
        </div>
      )}

      {(result.error || result.exit_code != null || (summary && summary !== stdout?.trim())) && (
        <DetailSection title={t("runs.result")}>
          {result.error && (
            <p
              className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-ui-label text-error-text"
              tabIndex={0}
            >
              {result.error}
            </p>
          )}
          {summary && summary !== stdout?.trim() && (
            <EvidenceBlock title={t("runs.resultPreview")} text={summary} onCopy={onCopy} wrap />
          )}
          {result.exit_code != null && (
            <p className="text-ui-caption text-muted">{t("runs.exitCode", { code: result.exit_code })}</p>
          )}
        </DetailSection>
      )}

      {(request.code || command || request.tool || argsText) && (
        <DetailSection title={t("runs.input")}>
          {request.tool && <p className="break-words text-ui-label text-text">{request.tool}</p>}
          {request.code_truncated === true && (
            <p className="text-ui-caption text-warn-text">{t("runs.codeTruncated")}</p>
          )}
          {request.code && <EvidenceBlock title={t("runs.code")} text={request.code} onCopy={onCopy} />}
          {command && <EvidenceBlock title={t("runs.command")} text={command} onCopy={onCopy} />}
          {argsText && <EvidenceBlock title={t("runs.parameters")} text={argsText} wrap />}
        </DetailSection>
      )}

      {(log.isPending || log.isError || log.data?.complete === false || stdout || stderr) && (
        <DetailSection title={t("runs.log")}>
          {log.isPending && (
            <p role="status" className="text-ui-caption text-muted">
              {t("common.loading")}
            </p>
          )}
          {log.isError && (
            <p role="alert" className="text-ui-caption text-error-text">
              {t("runs.logError")}
            </p>
          )}
          {(log.data?.complete === false || (!log.data && (stdout || stderr))) && (
            <p className="text-ui-caption text-muted">{t("runs.logPreview")}</p>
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
              <Button
                key={`${artifact.artifact_id}:${artifact.version}:${artifact.relation}`}
                onClick={() => onOpenArtifact(artifact)}
                className="max-w-full justify-start text-left"
              >
                <span className="min-w-0 break-all">
                  {artifact.artifact_id} · v{artifact.version} · {t(`runs.artifact.${artifact.relation}`)}
                </span>
                <ArrowUpRight size={13} aria-hidden="true" className="shrink-0" />
              </Button>
            ))}
          </div>
        </DetailSection>
      )}

      <details className="rounded-input border border-faint bg-surface p-3">
        <summary className="cursor-pointer text-ui-label font-medium text-text">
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
          {sessionId && (
            <Button primary onClick={() => onAsk(run, log.data)}>
              {t("runs.askAgent")}
            </Button>
          )}
          {locateHref && (
            <Link to={locateHref} className="inline-flex min-h-control items-center rounded-input px-3 text-ui-label font-medium text-link hover:bg-surface-hover hover:underline">
              {t("runs.locateExecution")}
            </Link>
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
      <ul className="space-y-2">
        {files.map((file) => (
          <li
            key={`${file.path}:${file.detection}`}
            className="flex min-w-0 items-center gap-2 rounded-input border border-faint bg-surface p-2"
          >
            <button
              type="button"
              onClick={() => onOpen(file.path)}
              className="flex min-h-8 min-w-0 flex-1 items-center gap-2 px-1 py-1.5 text-left text-ui-caption text-link hover:underline"
            >
              <span className="min-w-0 break-all font-mono">{file.path}</span>
              <ArrowUpRight size={13} aria-hidden="true" className="shrink-0" />
            </button>
            <IconButton icon={Crosshair} label={t("files.revealInTree")} onClick={() => onLocate(file.path)} />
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
        <p className="text-ui-caption font-medium text-muted">{title}</p>
        {onCopy && (
          <Button
            className="min-h-8 px-2.5 py-1 text-ui-caption"
            onClick={() => onCopy(text)}
            aria-label={t("runs.copyField", { field: title })}
          >
            {t("conversation.copy")}
          </Button>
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
      <h3 className="text-ui-label font-semibold text-text">{title}</h3>
      {children}
    </section>
  );
}
