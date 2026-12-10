import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { ArrowLeft } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { cn } from "../../lib/ui";
import { useResearchReturnTarget, type ResearchNavigationState } from "../sidebar/workspace-navigation";

export function BackToConversationLink({ to: destination, state }: { to?: string; state?: ResearchNavigationState } = {}) {
  const { t } = useTranslation();
  const { cwd = "" } = useParams<{ cwd: string }>();
  const researchReturn = useResearchReturnTarget(cwd);
  const to = destination ?? researchReturn.to;
  const navigationState = state ?? (destination ? undefined : researchReturn.state);
  return <Link to={to} state={navigationState} className="mb-1.5 inline-flex min-h-7 items-center gap-1.5 [@media(pointer:coarse)]:min-h-11 rounded-input pr-2 text-ui-label font-medium text-accent transition-colors hover:bg-surface-hover"><ArrowLeft size={14} />{t("conversation.backToConversation")}</Link>;
}

const pageWidths = {
  standard: "max-w-[1120px]",
  wide: "max-w-[1440px]",
} as const;
const pagePadding = "mx-auto w-full px-4 sm:px-6 lg:px-8";
const pageWidth = (width: keyof typeof pageWidths) => cn(pagePadding, pageWidths[width]);

export function WorkspacePage({
  children,
  className,
  contentClassName,
  fixedHeader,
  width = "standard",
}: {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  fixedHeader?: ReactNode;
  /** The research tools hub inventories wide manager surfaces and uses
   *  container queries for its rail and card columns, so it is not bound to
   *  the conversation-oriented reading width. */
  width?: keyof typeof pageWidths;
}) {
  if (fixedHeader) {
    return (
      <div className={cn("flex h-full min-h-0 flex-col bg-bg", className)}>
        <div className="shrink-0 overflow-hidden [scrollbar-gutter:stable]">
          <div className={cn(pageWidth(width), "pt-12 md:pt-6 lg:pt-8")}>{fixedHeader}</div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
          <div className={cn(pageWidth(width), "pb-6 pt-4 lg:pb-8", contentClassName)}>{children}</div>
        </div>
      </div>
    );
  }
  return (
    <div className={cn("h-full overflow-y-auto bg-bg [scrollbar-gutter:stable]", className)}>
      <div className={cn(pageWidth(width), "pb-6 pt-12 md:pt-6 lg:py-8", contentClassName)}>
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
  backState?: ResearchNavigationState;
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
