import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Check, CircleAlert, Hand, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { sessionApprovalSchema, approvalPreferencesSchema, type ApprovalMode } from "@pi-science/contracts";
import { request, responseError } from "../../lib/client/http";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { Dialog, DialogHeaderInset, Layout, LayoutContent, LayoutFooter } from "../ui/Dialog";

export function ApprovalModeMenu({ cwd, sessionId, disabled }: { cwd: string; sessionId: string | null; disabled: boolean }) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const [approval, setApproval] = useState<{ mode: ApprovalMode; revision: number }>({ mode: "ask", revision: 0 });
  const [loading, setLoading] = useState(true);
  const [defaultUnavailable, setDefaultUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);
  const [error, setError] = useState("");
  const [resetKind, setResetKind] = useState<"runtime" | "kernel" | null>(null);
  const identity = `${cwd}\0${sessionId ?? ""}`;
  const latest = useRef(identity); latest.current = identity;
  const retryMode = useRef<ApprovalMode | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const labels = { ask: zh ? "请求批准" : "Ask for approval", auto: zh ? "帮我批准" : "Approve safe actions", full: zh ? "完全访问" : "Full access" };
  const descriptions = {
    ask: zh ? "新增网络权限和需要审批的工具调用时询问" : "Ask for new network permissions and approval-gated tools",
    auto: zh ? "工作区内执行和公网 HTTPS；仅自动批准明确标注为安全只读的工具" : "Workspace execution and public HTTPS; auto-approve explicitly safe read-only tools",
    full: zh ? "访问用户目录文件、公网 HTTPS，并自动批准工具；禁止规则仍生效" : "Access home-directory files and public HTTPS; auto-approve tools; denials still apply",
  };
  const icons = { ask: Hand, auto: ShieldCheck, full: ShieldAlert };
  const statusId = useId();
  const busy = loading || saving;
  const modeConfirmed = !busy && !error && !defaultUnavailable;
  const Icon = busy ? Loader2 : modeConfirmed ? icons[approval.mode] : CircleAlert;
  const statusLabel = saving ? (zh ? "切换中…" : "Switching…")
    : loading ? (zh ? "加载模式…" : "Loading policy…")
    : defaultUnavailable ? (zh ? "选择审批模式" : "Choose approval mode")
    : error ? (zh ? "审批模式未确认" : "Approval mode unconfirmed")
    : labels[approval.mode];
  const menuLabel = zh ? "审批模式" : "Approval mode";
  const statusDescription = error ? `${statusLabel} · ${error}` : statusLabel;
  const endpoint = (id: string) => `/api/sessions/${encodeURIComponent(id)}/approval-mode?${new URLSearchParams({ cwd })}`;
  useEffect(() => {
    let cancelled = false;
    const draft = useRuntimeStore.getState().draftApproval;
    setApproval({ mode: !sessionId && draft?.cwd === cwd ? draft.approval.mode : "ask", revision: 0 }); setError(""); retryMode.current = null; setResetKind(null); setConfirmFull(false); setSaving(false); setDefaultUnavailable(false); setLoading(true);
    let refreshSequence = 0;
    const refresh = () => {
      const sequence = ++refreshSequence;
      if (!sessionId) {
        if (useRuntimeStore.getState().draftApproval?.cwd === cwd) { setLoading(false); return; }
        void request("/api/settings/approval").then(async (res) => {
          if (!res.ok) throw new Error(zh ? "无法读取默认审批模式，请明确选择模式。" : "Could not load the default approval mode. Choose a mode explicitly.");
          const parsedPreferences = approvalPreferencesSchema.safeParse(await res.json());
          if (!parsedPreferences.success) throw new Error(zh ? "默认审批配置无效，请明确选择模式。" : "Default approval settings are invalid. Choose a mode explicitly.");
          const preferences = parsedPreferences.data;
          const currentDraft = useRuntimeStore.getState().draftApproval;
          if (!cancelled && sequence === refreshSequence && currentDraft?.cwd !== cwd) {
            setApproval({ mode: preferences.defaultMode, revision: 0 }); setDefaultUnavailable(false); setError("");
          }
        }).catch((err) => { if (!cancelled && sequence === refreshSequence && useRuntimeStore.getState().draftApproval?.cwd !== cwd) { setDefaultUnavailable(true); setError(String(err.message ?? err)); } })
          .finally(() => { if (!cancelled && sequence === refreshSequence) setLoading(false); });
        return;
      }
      void request(endpoint(sessionId)).then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(responseError(data, "Could not load approval mode"));
        const parsed = sessionApprovalSchema.parse(data);
        if (!cancelled && sequence === refreshSequence) {
          setApproval((current) => current.revision > parsed.revision ? current : parsed);
          if (data.transitionPending === true) {
            retryMode.current = parsed.mode;
            setError(zh ? "审批变更尚未完成，请重试。" : "Approval transition is incomplete. Retry to finish revoking old permissions.");
          } else if (!retryMode.current) {
            setError("");
          }
        }
      }).catch((err) => { if (!cancelled && sequence === refreshSequence) setError(String(err.message ?? err)); })
        .finally(() => { if (!cancelled && sequence === refreshSequence) setLoading(false); });
    };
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
    return () => { cancelled = true; window.removeEventListener("pi-science-approval-preferences-changed", refresh); window.removeEventListener("pi-science-approval-mode-changed", onApprovalChanged); window.removeEventListener("focus", refresh); broadcast?.close(); if (channel.current === broadcast) channel.current = null; };
  // The endpoint is scoped exclusively by these two values.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, sessionId]);
  const change = async (mode: ApprovalMode) => {
    if (disabled || saving || loading) return;
    const initiatingIdentity = identity;
    retryMode.current = mode;
    setSaving(true); setError(""); setResetKind(null);
    try {
      if (!sessionId) {
        useRuntimeStore.setState({ draftApproval: { cwd, approval: { mode, acknowledgeFullAccess: mode === "full" } } });
        setApproval({ mode, revision: 0 }); setDefaultUnavailable(false); retryMode.current = null;
        return;
      }
      const id = sessionId;
      const res = await request(endpoint(id), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, revision: sessionId ? approval.revision : 0, acknowledgeFullAccess: mode === "full" }),
      });
      const data = await res.json();
      if (!res.ok) {
        const current = sessionApprovalSchema.safeParse(data.data);
        if (latest.current === initiatingIdentity && current.success) setApproval((previous) => previous.revision > current.data.revision ? previous : current.data);
        throw new Error(responseError(data, "Could not change approval mode"));
      }
      const parsed = sessionApprovalSchema.parse(data);
      channel.current?.postMessage({ type: "approval.mode.changed", cwd, sessionId: id, ...parsed });
      if (latest.current === initiatingIdentity) {
        retryMode.current = null;
        setApproval((current) => current.revision > parsed.revision ? current : parsed);
        setResetKind(data.runtimeRestarted === true ? "runtime" : data.kernelRestartCount > 0 ? "kernel" : null);
      }
    } catch (err) { if (latest.current === initiatingIdentity) setError(err instanceof Error ? err.message : String(err)); }
    finally { if (latest.current === initiatingIdentity) { setSaving(false); setConfirmFull(false); } }
  };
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
            type="button"
            aria-label={menuLabel}
            aria-describedby={statusId}
            title={`${menuLabel}: ${statusDescription}`}
            disabled={disabled || busy}
            className={`composer-approval-trigger flex min-h-7 min-w-7 items-center gap-1 rounded-input px-2 py-1 text-xs enabled:hover:bg-surface-2 disabled:cursor-not-allowed ${modeConfirmed && approval.mode === "full" ? "text-orange-500" : error ? "text-error-text" : "text-muted"}`}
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
              endContent={modeConfirmed && approval.mode === mode ? <Check size={15} /> : undefined}
              onClick={() => {
                if (mode !== approval.mode || defaultUnavailable) {
                  if (mode === "full") setConfirmFull(true);
                  else void change(mode);
                }
              }}
            />
          );
        })}
      </DropdownMenu>
      {resetKind && <span role="status" className="w-full max-w-60 [overflow-wrap:anywhere] text-xs text-muted">{resetKind === "runtime" ? (zh ? "已重置运行环境以重新绑定权限，内核变量已清除。" : "Runtime reset to rebind permissions; kernel variables were cleared.") : (zh ? "已回收旧权限内核，内核变量已清除；会话运行环境保持连接。" : "Old kernel permissions were revoked; kernel variables were cleared. The conversation runtime remains connected.")}</span>}
      {error && <span role="alert" className="w-full max-w-60 [overflow-wrap:anywhere] text-xs text-error-text">{error}{retryMode.current && <button type="button" disabled={busy || disabled} className="ml-2 min-h-7 text-link" onClick={() => void change(retryMode.current!)}>{zh ? "重试" : "Retry"}</button>}</span>}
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
                <Button label={zh ? "启用完全访问" : "Enable full access"} variant="destructive" isLoading={saving} isDisabled={disabled} onClick={() => void change("full")} />
              </LayoutFooter>
            }
          />
        </Dialog>
      )}
    </>
  );
}
