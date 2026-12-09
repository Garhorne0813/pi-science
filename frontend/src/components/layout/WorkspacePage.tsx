import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { ArrowLeft } from "lucide-react";
import { Link, useLocation, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { readLastConversation } from "../../lib/conversation/last-conversation";

export function BackToConversationLink({ to: destination, state }: { to?: string; state?: { workspaceReferenceSource: string } } = {}) {
  const { t } = useTranslation();
  const { cwd = "" } = useParams<{ cwd: string }>();
  const location = useLocation();
  const runtimeSessionId = useRuntimeStore(state => state.cwd === cwd ? state.activeSessionId : null);
  const searchParams = new URLSearchParams(location.search);
  const querySessionId = searchParams.get("session_id");
  const targetsNewConversation = searchParams.get("conversation") === "new";
  const sessionId = querySessionId || runtimeSessionId || readLastConversation(cwd);
  const root = `/workspace/${encodeURIComponent(cwd)}`;
  const to = destination ?? (targetsNewConversation ? `${root}/new` : sessionId ? `${root}/session/${encodeURIComponent(sessionId)}` : root);
  return <Link to={to} state={state} className="mb-1.5 inline-flex min-h-7 items-center gap-1.5 [@media(pointer:coarse)]:min-h-11 rounded-input pr-2 text-ui-label font-medium text-accent transition-colors hover:bg-surface-hover"><ArrowLeft size={14} />{t("conversation.backToConversation")}</Link>;
}

const pageWidth = "mx-auto w-full max-w-[1120px] px-4 sm:px-6 lg:px-8";

export function WorkspacePage({
  children,
  className,
  contentClassName,
  fixedHeader,
}: {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  fixedHeader?: ReactNode;
}) {
  if (fixedHeader) {
    return (
      <div className={cn("flex h-full min-h-0 flex-col bg-bg", className)}>
        <div className="shrink-0 overflow-hidden [scrollbar-gutter:stable]">
          <div className={cn(pageWidth, "pt-12 md:pt-6 lg:pt-8")}>{fixedHeader}</div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
          <div className={cn(pageWidth, "pb-6 pt-4 lg:pb-8", contentClassName)}>{children}</div>
        </div>
      </div>
    );
  }
  return (
    <div className={cn("h-full overflow-y-auto bg-bg [scrollbar-gutter:stable]", className)}>
      <div className={cn(pageWidth, "pb-6 pt-12 md:pt-6 lg:py-8", contentClassName)}>
        {children}
      </div>
    </div>
  );
}

export function WorkspacePageHeader({
  title,
  description,
  actions,
  backTo,
  backState,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  backTo?: string;
  backState?: { workspaceReferenceSource: string };
  className?: string;
}) {
  return (
    <header className={cn("flex flex-col gap-3 border-b border-faint pb-4 md:flex-row md:items-start md:justify-between", className)}>
      <div className="min-w-0 max-md:pl-10">
        <BackToConversationLink to={backTo} state={backState} />
        <h1 className="text-[20px] font-semibold leading-7 tracking-[-0.02em] text-text">{title}</h1>
        {description && <div className="mt-1 max-w-[65ch] text-ui-label leading-5 text-muted md:overflow-hidden md:text-ellipsis md:whitespace-nowrap">{description}</div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function WorkspacePageRefreshButton({
  label,
  loading = false,
  onClick,
}: {
  label: string;
  loading?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex min-h-9 min-w-9 shrink-0 items-center justify-center rounded-input border border-transparent text-muted transition-colors hover:border-border hover:bg-surface-hover hover:text-text"
    >
      <RefreshCw size={15} className={loading ? "animate-spin" : undefined} />
    </button>
  );
}
