import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Check, CircleAlert, Hand, Info, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { sessionApprovalSchema, approvalPreferencesSchema, type ApprovalMode } from "@pi-science/contracts";
import { request, responseError } from "../../lib/client/http";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { Dialog, DialogHeaderInset, Layout, LayoutContent, LayoutFooter } from "../ui/Dialog";
import { ComposerNotice } from "./ComposerNotice";

type Approval = { mode: ApprovalMode; revision: number };
type ApprovalFailure = { kind: "change" | "transition"; message: string; retry: Approval | null };
type ApprovalState = {
  approval: Approval;
  confirmed: boolean;
  readError: string | null;
  failure: ApprovalFailure | null;
  requiresSetup?: boolean;
};

function confirmedApproval(approval: Approval, failure: ApprovalFailure | null = null): ApprovalState {
  return { approval, confirmed: true, readError: null, failure };
}
type ApprovalRequests = {
  readSequence: number;
  writing: boolean;
  refreshQueued: boolean;
  refresh: () => void;
};

type ApprovalModeMenuProps = { cwd: string; sessionId: string | null; disabled: boolean; noticeTarget?: HTMLElement | null };

export function ApprovalModeMenu(props: ApprovalModeMenuProps) {
  return <ScopedApprovalModeMenu key={`${props.cwd}\0${props.sessionId ?? ""}`} {...props} />;
}

function ScopedApprovalModeMenu({ cwd, sessionId, disabled, noticeTarget }: ApprovalModeMenuProps) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const [{ approval, confirmed, readError, failure, requiresSetup }, setPolicy] = useState<ApprovalState>({
    approval: { mode: "ask", revision: 0 },
    confirmed: false,
    readError: null,
    failure: null,
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);
  const [resetKind, setResetKind] = useState<"runtime" | "kernel" | null>(null);
  const requests = useRef<ApprovalRequests | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const labels = { ask: zh ? "请求批准" : "Ask for approval", auto: zh ? "帮我批准" : "Approve safe actions", full: zh ? "完全访问" : "Full access" };
  const descriptions = {
    ask: zh ? "新增网络权限和需要审批的工具调用时询问" : "Ask for new network permissions and approval-gated tools",
    auto: zh ? "工作区内执行和公网 HTTPS；仅自动批准明确标注为安全只读的工具" : "Workspace execution and public HTTPS; auto-approve explicitly safe read-only tools",
    full: zh ? "访问用户目录文件、公网 HTTPS，并自动批准工具；禁止规则仍生效" : "Access home-directory files and public HTTPS; auto-approve tools; denials still apply",
  };
  const icons = { ask: Hand, auto: ShieldCheck, full: ShieldAlert };
  const statusId = useId();
  const busy = loading || saving;
  const readFailed = sessionId !== null && readError !== null;
  const defaultUnavailable = sessionId === null && (requiresSetup || readError !== null);
  const retry = readError === null ? failure?.retry : null;
  const error = readError ?? failure?.message;
  const modeConfirmed = !busy && confirmed;
  const Icon = busy ? Loader2 : modeConfirmed ? icons[approval.mode] : requiresSetup ? Info : CircleAlert;
  const chooseLabel = zh ? "选择审批模式" : "Choose approval mode";
  const setupMessage = zh ? "为当前会话选择审批模式。" : "Choose an approval mode for this conversation.";
  const statusLabel = saving ? (zh ? "切换中…" : "Switching…")
    : loading ? (zh ? "加载模式…" : "Loading policy…")
    : defaultUnavailable ? chooseLabel
    : !confirmed ? (zh ? "审批模式未确认" : "Approval mode unconfirmed")
    : labels[approval.mode];
  const menuLabel = zh ? "审批模式" : "Approval mode";
  const reloadLabel = zh ? "重新读取审批模式" : "Reload approval mode";
  const chooseTransitionMode = zh ? "审批变更尚未完成，请选择要应用的模式。" : "Approval transition is incomplete. Choose the mode to apply.";
  const readMessages = useEffectEvent(() => ({
    incomplete: zh ? "审批变更尚未完成，请重试。" : "Approval transition is incomplete. Retry to finish revoking old permissions.",
    chooseMode: chooseTransitionMode,
    defaultUnavailable: zh ? "无法读取默认审批模式，请明确选择模式。" : "Could not load the default approval mode. Choose a mode explicitly.",
    defaultInvalid: zh ? "默认审批配置无效，请明确选择模式。" : "Default approval settings are invalid. Choose a mode explicitly.",
  }));
  const statusMessage = error ?? (requiresSetup ? setupMessage : null);
  const statusDescription = !modeConfirmed && statusMessage ? `${statusLabel} · ${statusMessage}` : statusLabel;
  const endpoint = sessionId && `/api/sessions/${encodeURIComponent(sessionId)}/approval-mode?${new URLSearchParams({ cwd })}`;

  useEffect(() => {
    const scope: ApprovalRequests = { readSequence: 0, writing: false, refreshQueued: false, refresh };
    requests.current = scope;

    function refresh() {
      if (scope.writing) {
        scope.refreshQueued = true;
        return;
      }
      const sequence = ++scope.readSequence;
      const isCurrent = () => requests.current === scope && sequence === scope.readSequence;
      const draft = useRuntimeStore.getState().draftApproval;
      if (!endpoint && draft?.cwd === cwd) {
        setPolicy(confirmedApproval({ mode: draft.approval.mode, revision: 0 }));
        setLoading(false);
        return;
      }

      void request(endpoint || "/api/settings/approval").then(async (res) => {
        if (endpoint) {
          const data = await res.json();
          if (!res.ok) throw new Error(responseError(data, "Could not load approval mode"));
          const parsed = sessionApprovalSchema.parse(data);
          if (!isCurrent()) return;
          const { incomplete, chooseMode } = readMessages();
          setPolicy((current) => {
            if (parsed.revision < current.approval.revision) return current;
            if (data.transitionPending === true) {
              const target = current.failure?.kind === "transition" ? current.failure.retry : null;
              const retry = target?.revision === parsed.revision ? target : null;
              // The transition can fail before saving the requested mode.
              return {
                approval: parsed,
                confirmed: false,
                readError: null,
                failure: { kind: "transition", message: retry ? incomplete : chooseMode, retry },
              };
            }
            const failedChange = current.failure?.kind === "change" ? current.failure : null;
            const target = failedChange?.retry;
            // A confirmed read retires transition retries, including same-revision
            // completions. An ordinary failure can still be retried at its own revision.
            const keepFailure = target?.revision === parsed.revision && target.mode !== parsed.mode;
            return confirmedApproval(parsed, keepFailure ? failedChange : null);
          });
          return;
        }

        if (res.status === 404) {
          if (isCurrent() && useRuntimeStore.getState().draftApproval?.cwd !== cwd) {
            setPolicy((current) => ({ ...current, confirmed: false, readError: null, failure: null, requiresSetup: true }));
          }
          return;
        }
        if (!res.ok) throw new Error(readMessages().defaultUnavailable);
        const preferences = approvalPreferencesSchema.safeParse(await res.json());
        if (!preferences.success) throw new Error(readMessages().defaultInvalid);
        if (isCurrent() && useRuntimeStore.getState().draftApproval?.cwd !== cwd) {
          setPolicy(confirmedApproval({ mode: preferences.data.defaultMode, revision: 0 }));
        }
      }).catch((err) => {
        if (isCurrent() && (endpoint || useRuntimeStore.getState().draftApproval?.cwd !== cwd)) {
          setPolicy((current) => ({ ...current, confirmed: false, requiresSetup: false, readError: String(err.message ?? err) }));
        }
      }).finally(() => { if (isCurrent()) setLoading(false); });
    }

    refresh();
    const broadcast = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("pi-science-approval");
    channel.current = broadcast;
    if (broadcast) broadcast.onmessage = (event) => {
      if (!sessionId && event.data?.type === "approval.preferences.changed") refresh();
      if (sessionId && event.data?.cwd === cwd && event.data?.sessionId === sessionId) refresh();
    };
    const onApprovalChanged = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.cwd === cwd && detail?.sessionId === sessionId) refresh();
    };
    window.addEventListener("pi-science-approval-mode-changed", onApprovalChanged);
    window.addEventListener("pi-science-approval-preferences-changed", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      requests.current = null;
      window.removeEventListener("pi-science-approval-preferences-changed", refresh);
      window.removeEventListener("pi-science-approval-mode-changed", onApprovalChanged);
      window.removeEventListener("focus", refresh);
      broadcast?.close();
      channel.current = null;
    };
  }, [cwd, sessionId, endpoint]);

  const reload = () => {
    setLoading(true);
    requests.current?.refresh();
  };

  const change = async (mode: ApprovalMode, revision = approval.revision) => {
    const scope = requests.current;
    if (!scope || scope.writing || disabled || busy || readFailed) return;
    scope.writing = true;
    // Reads started before the PUT cannot update the policy or its retry target.
    scope.readSequence++;
    setSaving(true);
    setResetKind(null);
    try {
      if (!endpoint) {
        useRuntimeStore.setState({ draftApproval: { cwd, approval: { mode, acknowledgeFullAccess: mode === "full" } } });
        setPolicy(confirmedApproval({ mode, revision: 0 }));
        return;
      }
      const res = await request(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, revision, acknowledgeFullAccess: mode === "full" }),
      });
      const data = await res.json();
      if (requests.current !== scope) return;
      if (!res.ok) {
        const current = sessionApprovalSchema.safeParse(data.data);
        const transition = data.code === "permission_transition_failed";
        const conflict = data.code === "approval_revision_conflict";
        const currentApproval = current.success && current.data.revision >= revision ? current.data : approval;
        const canRetry = !conflict && (currentApproval.revision === revision || (transition && currentApproval.mode === mode));
        const message = responseError(data, "Could not change approval mode");
        setPolicy({
          approval: currentApproval,
          confirmed: false,
          readError: conflict ? message : null,
          failure: conflict ? null : {
            kind: transition ? "transition" : "change",
            message: transition && !canRetry ? `${message} ${chooseTransitionMode}` : message,
            retry: canRetry ? { mode, revision: currentApproval.revision } : null,
          },
        });
        return;
      }
      const parsed = sessionApprovalSchema.parse(data);
      setPolicy(confirmedApproval(parsed));
      setResetKind(data.runtimeRestarted === true ? "runtime" : data.kernelRestartCount > 0 ? "kernel" : null);
      channel.current?.postMessage({ type: "approval.mode.changed", cwd, sessionId, ...parsed });
    } catch (err) {
      if (requests.current === scope) {
        setPolicy({
          approval,
          confirmed: false,
          readError: null,
          failure: { kind: "change", message: err instanceof Error ? err.message : String(err), retry: { mode, revision } },
        });
      }
    } finally {
      if (requests.current === scope) {
        scope.writing = false;
        setSaving(false);
        setConfirmFull(false);
        if (scope.refreshQueued) {
          scope.refreshQueued = false;
          scope.refresh();
        }
      }
    }
  };
  const notice = (
    <>
      {resetKind && <ComposerNotice>{resetKind === "runtime" ? (zh ? "已重置运行环境以重新绑定权限，内核变量已清除。" : "Runtime reset to rebind permissions; kernel variables were cleared.") : (zh ? "已回收旧权限内核，内核变量已清除；会话运行环境保持连接。" : "Old kernel permissions were revoked; kernel variables were cleared. The conversation runtime remains connected.")}</ComposerNotice>}
      {statusMessage && (
        <ComposerNotice error={Boolean(error)} actions={<>
          {defaultUnavailable && <button type="button" disabled={busy || disabled} onClick={() => menuTrigger.current?.click()}>{chooseLabel}</button>}
          {retry && <button type="button" disabled={busy || disabled} onClick={() => void change(retry.mode, retry.revision)}>{zh ? "重试" : "Retry"}</button>}
          {(readFailed || (defaultUnavailable && error) || (!retry && failure?.kind === "change")) && (
            <button type="button" disabled={busy} onClick={reload}>{reloadLabel}</button>
          )}
          {modeConfirmed && failure && (
            <button type="button" onClick={() => setPolicy((current) => current.failure === failure ? { ...current, failure: null } : current)}>{zh ? "放弃重试" : "Dismiss retry"}</button>
          )}
        </>}>{statusMessage}</ComposerNotice>
      )}
    </>
  );
  return (
    <>
      <DropdownMenu
        placement="above"
        alignment="start"
        menuWidth={320}
        className="w-80 max-w-[calc(100vw-32px)]"
        renderTrigger={(triggerProps) => (
          <button
            {...triggerProps}
            ref={(element) => { triggerProps.ref(element); menuTrigger.current = element; }}
            type="button"
            aria-label={menuLabel}
            aria-describedby={statusId}
            title={`${menuLabel}: ${statusDescription}`}
            disabled={disabled || busy}
            className={`composer-approval-trigger flex min-h-7 min-w-7 items-center gap-1 rounded-input px-2 py-1 text-xs enabled:hover:bg-surface-2 disabled:cursor-not-allowed ${modeConfirmed && approval.mode === "full" ? "text-orange-500" : !modeConfirmed && error ? "text-error-text" : "text-muted"}`}
          >
            <Icon size={14} aria-hidden="true" className={busy ? "shrink-0 motion-safe:animate-spin" : "shrink-0"} />
            <span className="composer-approval-label truncate">{statusLabel}</span>
            <span id={statusId} hidden>{statusDescription}</span>
          </button>
        )}
        header={<div className="w-80 max-w-[calc(100vw-32px)] px-2 py-1 text-xs text-muted">{zh ? "当前会话的审批方式" : "Approval policy for this conversation"}</div>}
        footer={<div className="w-80 max-w-[calc(100vw-32px)] px-2 py-1.5 text-[11px] text-muted">{zh ? "新模式用于之后的工具调用；需要撤销权限或重绑内核时会重置运行环境。任务进行中不可切换。" : "New calls use the selected policy. Revoking permissions or rebinding kernels may reset the runtime. Stop active tasks first."}</div>}
      >
        {(["ask", "auto", "full"] as const).map((mode) => {
          const ItemIcon = icons[mode];
          return (
            <DropdownMenuItem
              key={mode}
              icon={<ItemIcon size={16} />}
              label={labels[mode]}
              description={descriptions[mode]}
              variant={mode === "full" ? "destructive" : "default"}
              isDisabled={readFailed || (failure?.kind === "change" && mode === approval.mode)}
              endContent={modeConfirmed && approval.mode === mode ? <Check size={15} /> : undefined}
              onClick={() => {
                if (!readFailed && (mode !== approval.mode || defaultUnavailable || failure?.kind === "transition")) {
                  if (mode === "full") setConfirmFull(true);
                  else void change(mode);
                }
              }}
            />
          );
        })}
      </DropdownMenu>
      {noticeTarget ? createPortal(notice, noticeTarget) : noticeTarget === undefined ? notice : null}
      {confirmFull && (
        <Dialog
          isOpen
          onOpenChange={(open) => { if (!open && !saving) setConfirmFull(false); }}
          width="min(420px, calc(100vw - 32px))"
          padding={0}
          purpose="form"
          className="ui-dialog overflow-hidden"
        >
          <Layout
            header={
              <DialogHeaderInset
                title={zh ? "启用此会话的完全访问？" : "Enable full access for this conversation?"}
                hasDivider
                onOpenChange={(open) => { if (!open && !saving) setConfirmFull(false); }}
              />
            }
            content={
              <LayoutContent className="p-5">
                <p className="text-sm text-muted">
                  {zh ? "智能体将能够读取和修改用户目录内的文件、访问公网 HTTPS，并自动批准当前会话的工具调用。已有禁止规则、应用私有数据和受限子任务边界仍保留。需要重新绑定内核权限时会重置运行环境。仅在信任本次任务时启用。" : "The agent can read and modify home-directory files, use public HTTPS, and automatically approve this conversation’s tools. Existing denials, private application data and confined-task boundaries remain protected. Rebinding kernel permissions may reset the runtime. Enable only for tasks you trust."}
                </p>
              </LayoutContent>
            }
            footer={
              <LayoutFooter hasDivider className="flex justify-end gap-3 px-5 py-3.5">
                <Button label={zh ? "取消" : "Cancel"} variant="ghost" isDisabled={saving} onClick={() => setConfirmFull(false)} />
                <Button label={zh ? "启用完全访问" : "Enable full access"} variant="destructive" isLoading={saving} isDisabled={disabled || loading || readFailed} onClick={() => void change("full")} />
              </LayoutFooter>
            }
          />
        </Dialog>
      )}
    </>
  );
}
