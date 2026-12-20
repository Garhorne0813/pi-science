import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Popover } from "@astryxdesign/core/Popover";
import { ArrowUpRight, Clock3 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ExecutionRecord } from "@pi-science/contracts";
import type { ToolCallBlock } from "../../types/thread";
import { queryClient } from "../../lib/client/query-client";
import { cancelBackgroundNotebook, cancelRunJob, isActiveExecution, isWaitingInForeground, releaseForegroundWait, runsPageQuery } from "../../lib/runs";
import { subscribeExecutionInvalidation } from "../../lib/runs/execution-events";

const lookupKey = (operationId?: string, callId?: string) => JSON.stringify([operationId, callId]);
type BackgroundState = {
  cwd: string;
  records: ExecutionRecord[];
  activeCount: number;
  byCall: Map<string, ExecutionRecord>;
  byId: Map<string, ExecutionRecord>;
  onOpen: (id: string) => void;
};
const BackgroundContext = createContext<BackgroundState | null>(null);
const empty: ExecutionRecord[] = [];

export function BackgroundExecutionsProvider({ cwd, sessionId, onOpen, children }: {
  cwd: string;
  sessionId?: string | null;
  onOpen: (id: string) => void;
  children: ReactNode;
}) {
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!sessionId) return;
    return subscribeExecutionInvalidation(cwd, { onConnectionChange: setConnected });
  }, [cwd, sessionId]);
  const query = useQuery({
    ...runsPageQuery(cwd, { session_id: sessionId ?? "", limit: 100, background: true }, connected),
    enabled: Boolean(sessionId),
  }, queryClient);
  const records = query.data?.executions ?? empty;
  const activeCount = query.data?.activeCount ?? 0;
  const value = useMemo(() => ({
    cwd, records, activeCount, onOpen,
    byCall: new Map(records.filter((record) => record.correlation.tool_call_id).map((record) =>
      [lookupKey(record.correlation.operation_id, record.correlation.tool_call_id), record])),
    byId: new Map(records.map((record) => [record.execution_id, record])),
  }), [cwd, records, activeCount, onOpen]);
  return <BackgroundContext.Provider value={value}>{children}</BackgroundContext.Provider>;
}

export function useBackgroundExecution(block: ToolCallBlock) {
  const context = useContext(BackgroundContext);
  if (!context || (block.tool !== "bash" && block.tool !== "notebook_run")) return null;
  const details = block.details as { execution_id?: string; status?: ExecutionRecord["status"]; background?: boolean } | undefined;
  const run = context.byCall.get(lookupKey(block.runId, block.callId)) ??
    context.byCall.get(lookupKey(block.operationId, block.callId)) ??
    (details?.execution_id ? context.byId.get(details.execution_id) : undefined);
  const id = run?.execution_id ?? (details?.background ? details.execution_id : undefined);
  return id ? { run, settledStatus: details?.status, open: () => context.onOpen(id) } : null;
}

const actionClass = "inline-flex min-h-7 items-center gap-1 rounded-input px-2 text-ui-caption text-accent hover:bg-surface-hover disabled:opacity-50";

function RunningExecution({ run, cwd, onOpen }: { run: ExecutionRecord; cwd: string; onOpen: () => void }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, Math.floor((now - Date.parse(run.started_at ?? run.created_at)) / 1000));
  const jobId = run.kind === "job" ? run.correlation.job_id : undefined;
  const cancel = useMutation({
    mutationFn: () => jobId ? cancelRunJob(cwd, jobId) : cancelBackgroundNotebook(cwd, run.execution_id),
  }, queryClient);
  const detach = useMutation({ mutationFn: () => releaseForegroundWait(cwd, run.execution_id) }, queryClient);
  const progress = run.result.progress as { current?: number; total?: number } | undefined;
  const name = typeof run.request.description === "string" && run.request.description.trim()
    ? run.request.description
    : t(run.request.tool === "bash" ? "conversation.background.bash" : "conversation.background.notebook");
  return <li className="min-w-0 space-y-2 px-3 py-2.5">
    <div className="flex items-center gap-2 text-ui-caption">
      <span className="min-w-0 flex-1 truncate font-medium text-text" title={name}>{name}</span>
      {Number.isFinite(elapsed) && <time className="shrink-0 tabular-nums text-muted">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}</time>}
    </div>
    {typeof progress?.current === "number" && typeof progress.total === "number" && (
      <div className="text-ui-micro text-muted">{t("runs.notebookProgress", progress)}</div>
    )}
    <div className="flex flex-wrap gap-1">
      <button type="button" className={actionClass} onClick={onOpen}><ArrowUpRight size={13} aria-hidden />{t("conversation.background.viewLogs")}</button>
      {isWaitingInForeground(run, now) && <button type="button" className={actionClass} disabled={detach.isPending} onClick={() => detach.mutate()}>{t("conversation.background.detach")}</button>}
      <button type="button" className={actionClass} disabled={cancel.isPending} onClick={() => cancel.mutate()}>{t("runs.cancelExecution")}</button>
    </div>
    {(cancel.error || detach.error) && <p role="alert" className="break-words text-ui-micro text-error-text">{(cancel.error ?? detach.error)?.message}</p>}
  </li>;
}

export function BackgroundExecutionDock({ waiting }: { waiting: boolean }) {
  const context = useContext(BackgroundContext);
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  const active = context?.records.filter(isActiveExecution) ?? empty;
  useEffect(() => {
    if (!active.length) setOpen(false);
  }, [active.length]);
  if (!context || (!active.length && !waiting)) return null;
  const label = t("conversation.background.running", { count: context.activeCount });
  return <div className="relative z-10 mx-auto flex w-full max-w-[var(--conversation-composer-width)] items-center gap-2 px-2 pb-2">
    {active.length > 0 && <Popover
      isOpen={open}
      onOpenChange={setOpen}
      placement="above"
      alignment="start"
      width={320}
      padding={0}
      label={label}
      hasCloseButton={false}
      content={<ul className="max-h-[min(55vh,360px)] divide-y divide-faint overflow-y-auto">
        {active.map((run) => <RunningExecution key={run.execution_id} cwd={context.cwd} run={run} onOpen={() => {
          setOpen(false);
          context.onOpen(run.execution_id);
        }} />)}
      </ul>}
    >
      {(triggerProps) => <button {...triggerProps} type="button" className="inline-flex min-h-8 items-center gap-1.5 rounded-input border border-faint bg-surface px-2.5 text-ui-caption text-muted hover:text-text">
        <Clock3 size={13} aria-hidden />{label}
      </button>}
    </Popover>}
    {waiting && <span role="status" className="text-ui-caption text-muted">{t("conversation.background.agentWaiting")}</span>}
  </div>;
}
