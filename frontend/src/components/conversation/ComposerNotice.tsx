import type { ReactNode } from "react";
import { CircleAlert, Info } from "lucide-react";

/** Feedback shared by the setup and recovery controls above the composer. */
export function ComposerNotice({ children, actions, error = false }: {
  children: ReactNode;
  actions?: ReactNode;
  error?: boolean;
}) {
  const Icon = error ? CircleAlert : Info;
  return (
    <div className="relative mb-2 flex items-start gap-2.5 rounded-input border border-border bg-surface-raised px-3 py-2 text-ui-label text-text">
      <Icon className={`mt-0.5 size-4 shrink-0 ${error ? "text-error-text" : "text-accent"}`} aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span role={error ? "alert" : "status"} className="min-w-0 flex-[1_1_16rem] wrap-anywhere">{children}</span>
        {actions && <div className="flex flex-wrap gap-x-3 gap-y-1 [&_button]:min-h-6 [&_button]:text-left [&_button]:font-medium [&_button]:text-link [&_button:enabled:hover]:underline [&_button:disabled]:opacity-50">{actions}</div>}
      </div>
    </div>
  );
}
