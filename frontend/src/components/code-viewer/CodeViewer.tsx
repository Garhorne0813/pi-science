import { useMemo, useRef, type ClipboardEvent } from "react";
import { useTranslation } from "react-i18next";
import hljs from "highlight.js/lib/common";
import { cn } from "@/lib/ui";
import { shouldSkipAutoDetect, shouldSkipHighlight } from "@/lib/artifacts/highlight-policy";
import { isSelectAllShortcut, selectAllWithin } from "@/lib/ui/select-all-within";
import "./highlight-theme.css";

interface Props {
  code: string;
  language?: string;
  startLine?: number;
  className?: string;
  fontSize?: number;
}

/** Index in the original string for an offset in the LF display string. Only
 * CRLF changes length. A bare CR consumes one character in both strings. */
function originalOffset(source: string, displayOffset: number) {
  let offset = displayOffset;
  for (let cr = source.indexOf("\r\n"); cr !== -1 && cr < offset; cr = source.indexOf("\r\n", cr + 2)) {
    offset += 1;
  }
  return offset;
}

/** Read-only code with a line-number gutter. Scrolls horizontally without wrapping. */
export function CodeViewer({ code, language, startLine = 1, className, fontSize = 12.5 }: Props) {
  const { t } = useTranslation();
  const codeRef = useRef<HTMLElement>(null);
  const { display, skipReason, html } = useMemo(() => {
    const display = code.replace(/\r\n?/g, "\n");
    if (shouldSkipHighlight(code)) return { display, skipReason: "size" };
    if (!language && shouldSkipAutoDetect(code)) return { display, skipReason: "noLanguage" };
    try {
      if (!language) return { display, html: hljs.highlightAuto(display).value };
      if (language !== "plaintext" && hljs.getLanguage(language)) {
        return { display, html: hljs.highlight(display, { language }).value };
      }
    } catch {
      // A failed grammar still leaves the source available as plain text.
    }
    return { display };
  }, [code, language]);

  const gutter = useMemo(() => {
    let lines = 1;
    for (let lf = display.indexOf("\n"); lf !== -1 && lf < display.length - 1; lf = display.indexOf("\n", lf + 1)) {
      lines += 1;
    }
    return Array.from({ length: lines }, (_, index) => startLine + index).join("\n");
  }, [display, startLine]);

  function copySourceSelection(event: ClipboardEvent<HTMLDivElement>) {
    const element = codeRef.current;
    const selection = element?.ownerDocument.getSelection();
    if (!element || !selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    const selected = selection.getRangeAt(0);
    if (!element.contains(selected.startContainer) || !element.contains(selected.endContainer)) return;

    const prefix = selected.cloneRange();
    prefix.selectNodeContents(element);
    prefix.setEnd(selected.startContainer, selected.startOffset);
    const start = prefix.toString().length;
    const end = start + selected.toString().length;
    event.clipboardData.setData("text/plain", code.slice(originalOffset(code, start), originalOffset(code, end)));
    event.preventDefault();
  }

  const viewer = (
    <div
      className={cn("flex overflow-x-auto rounded-input border border-border bg-surface font-mono leading-[1.55] outline-none focus-visible:ring-2 focus-visible:ring-accent/40", className)}
      style={{ fontSize: Math.round(fontSize * 100) / 100 }}
      tabIndex={0}
      onCopy={copySourceSelection}
      onKeyDown={(event) => {
        if (!isSelectAllShortcut(event.nativeEvent) || !codeRef.current) return;
        if (selectAllWithin(codeRef.current)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <pre
        aria-hidden="true"
        className="shrink-0 select-none whitespace-pre border-r border-border bg-surface-2 px-3 py-3 text-right text-muted tabular-nums"
      >
        {gutter}
      </pre>
      <pre className="min-w-max flex-1 overflow-visible whitespace-pre px-4 py-3">
        <code
          ref={codeRef}
          className="hljs bg-transparent"
          dangerouslySetInnerHTML={html === undefined ? undefined : { __html: html }}
        >
          {html === undefined ? display : undefined}
        </code>
      </pre>
    </div>
  );

  if (!skipReason) return viewer;
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col gap-2">
      <div
        role="status"
        className="rounded-input border border-accent/25 bg-accent/5 px-3 py-2 text-xs text-muted"
      >
        {t(skipReason === "size" ? "filePreview.highlightSkipped" : "filePreview.highlightSkippedNoLanguage")}
      </div>
      {viewer}
    </div>
  );
}
