import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/ui";

/** Chat code block chrome: 12px radius shell with a sticky banner holding
 *  the fence language, optional extra actions (Run) and a copy button. The
 *  <pre> keeps its own horizontal scroll, so long lines never move the page;
 *  the banner sticks to the top of the message scroller while reading. */
export function CodeBlockFrame({
  language,
  code,
  preClassName,
  bannerExtra,
  streaming = false,
  children,
}: {
  language?: string | null;
  code: string;
  preClassName?: string;
  bannerExtra?: React.ReactNode;
  streaming?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [code]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      // Clipboard access can be unavailable outside a secure browser context.
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className={cn("my-3 rounded-card bg-surface-2/75 text-[13px] leading-5", streaming && "code-stream-bar")}>
      {/* The banner is chrome, not message prose: its language label and action
          labels must not land in a text selection, or a quote would report words
          the message never contained. */}
      <div className="sticky top-0 z-[6] flex select-none items-center gap-2 rounded-t-card bg-surface-2/95 px-3 py-1.5 backdrop-blur-sm">
        {language && (
          <span className="min-w-0 truncate font-mono text-[11px] font-medium text-muted">{language}</span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {bannerExtra}
          <button
            type="button"
            onClick={() => void copy()}
            aria-label={copied ? t("conversation.copied") : t("conversation.copy")}
            title={copied ? t("conversation.copied") : t("conversation.copy")}
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded-small transition-colors hover:bg-surface-raised",
              copied ? "text-ok-text" : "text-muted hover:text-text",
            )}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        </div>
      </div>
      {/* tabIndex makes the horizontal scroller keyboard-reachable (axe
          scrollable-region-focusable); the focus ring is visible for
          keyboard users. */}
      <pre
        tabIndex={0}
        className={cn("overflow-x-auto rounded-b-card p-3 font-mono focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent/60 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-text", preClassName)}
      >
        {children}
      </pre>
    </div>
  );
}
