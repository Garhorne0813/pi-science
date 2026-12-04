import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { EmptyState as AstryxEmptyState } from "@astryxdesign/core/EmptyState";
import { cn } from "../../lib/ui";

export const inputClass = "min-h-control min-w-0 rounded-input border border-border bg-surface-raised px-3 py-2 text-ui-label text-text outline-none transition-[border-color,box-shadow,background-color] duration-fast ease-standard placeholder:text-muted/75 focus:border-accent focus:ring-2 focus:ring-accent/15 disabled:opacity-50";
export const buttonClass = "inline-flex min-h-control items-center justify-center gap-2 rounded-input border border-border bg-surface-raised px-3.5 py-2 text-ui-label font-medium text-text transition-[color,background-color,border-color,box-shadow] duration-fast ease-standard hover:border-strong hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50";

export function Button({
  primary,
  className,
  type = "button",
  disabled,
  children,
  onClick,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  const label = props["aria-label"] ?? (typeof children === "string" ? children : "");
  return (
    <AstryxButton
      type={type === "submit" || type === "reset" ? type : "button"}
      variant={primary ? "primary" : "secondary"}
      isDisabled={disabled}
      label={label}
      className={cn(className)}
      onClick={onClick}
      {...(props as Record<string, unknown>)}
    >
      {children}
    </AstryxButton>
  );
}

export function ErrorState({
  children,
  retry,
  retryLabel,
  busy,
}: {
  children: ReactNode;
  retry: () => void;
  retryLabel: string;
  busy?: boolean;
}) {
  return (
    <Banner
      status="error"
      role="alert"
      collapsible={false}
      title={children}
      endContent={
        <AstryxButton
          label={retryLabel}
          variant="secondary"
          size="sm"
          isDisabled={busy}
          onClick={retry}
        />
      }
    />
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  if (typeof children === "string") {
    return (
      <div role="status">
        <AstryxEmptyState title={children} isCompact />
      </div>
    );
  }
  return <div role="status" className="py-card text-ui-body text-muted">{children}</div>;
}
