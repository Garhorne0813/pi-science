import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, Atom, ChevronDown, ChevronUp, Loader2, File, FolderOpen, PanelsTopLeft } from "lucide-react";
import { cn } from "../../lib/ui";
import { randomUUID } from "../../lib/client/random-id";
import { useUiStore } from "../../lib/ui";
import { useRuntimeStore } from "../../lib/agent-runtime";
import type { AgentMessageBlock, StatusLineBlock, ThreadBlock, UserMessageBlock } from "../../types/thread";
import { MarkdownViewer, type CodeRunner } from "../markdown-viewer/MarkdownViewer";
import { normalizeArtifactPath, pinnedFileInspector, pinnedReferenceMap } from "../../lib/artifacts";
import type { PublishedReference } from "../../lib/artifacts/artifact-versions";
import { TurnFooter } from "./TurnFooter";
import { TurnScienceReview } from "./TurnScienceReview";
import { previewUrl, referencesFromMessage, visibleUserMessage } from "../../lib/files";
import { agentActionTextByTurns, parseSuggestions } from "../../lib/conversation";
import { numberCitations, referenceSections, splitReferenceSections } from "../../lib/citations";
import { CitationNumberingProvider } from "../markdown-viewer/CitationNumbering";
import { MessageActions, MessageSelectionQuoteMenu, type MessageSelectionAnchor } from "./MessageActions";
import { buildMessageQuote, selectedTextWithin, useMessageQuoteStore, type MessageQuoteScope, type MessageQuoteSource } from "../../lib/conversation/message-quote";
import { messageAnchorId, quotedMessagesFromMessage } from "../../lib/conversation/quoted-message";
import { buildTurnPresentations, turnBlockIds, type TurnPresentation } from "../../lib/conversation/turn-presentation";
import { AgentActivity } from "./AgentActivity";
import { isLiveLifecycle } from "../../lib/conversation/turn-presentation";
import { parseWorkbenchQuote } from "../../lib/conversation/workbench-quote";
import { WorkbenchQuoteSummary } from "./WorkbenchQuoteSummary";

function WorkbenchCard({ cwd, input, output }: { cwd: string; input?: Record<string, unknown>; output?: string }) {
  const { t } = useTranslation();
  let id: unknown;
  try { id = JSON.parse(output ?? "").id; } catch { return null; }
  if (typeof id !== "string" || !/^([0-9a-f]{8}-)([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return null;
  const boardId = id;
  const title = typeof input?.title === "string" && input.title.trim() ? input.title : t("science.title");
  return (
    <button
      type="button"
      onClick={() => useUiStore.getState().openInspector({ variant: "workbench", boardId, cwd, title, token: randomUUID() })}
      className="group my-2 flex w-full min-w-0 items-center gap-3 rounded-card border border-border bg-surface-raised px-3.5 py-3 text-left transition-[border-color,background-color] duration-fast ease-standard hover:border-strong hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-input bg-surface-2 text-muted ring-1 ring-inset ring-border">
        <PanelsTopLeft size={17} strokeWidth={1.75} aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-label font-semibold text-text">{title}</span>
        <span className="mt-0.5 block truncate text-ui-caption text-muted">{t("science.latest")}</span>
      </span>
      <ArrowRight size={15} aria-hidden="true" className="shrink-0 text-muted transition-transform duration-fast group-hover:translate-x-0.5 group-hover:text-text" />
    </button>
  );
}

function WorkbenchQuotedMessage({ text }: { text: string }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => parseWorkbenchQuote(text), [text]);
  return (
    <div className="max-w-full rounded-input border-l-2 border-accent/40 bg-surface-2/60 px-2.5 py-1.5 text-left">
      <div className="flex items-center gap-1.5">
        <Atom size={11} className="shrink-0 text-accent" aria-hidden="true" />
        <span className="text-[10px] font-medium text-accent">{t("science.title")}</span>
        {summary && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            className="ml-auto flex items-center rounded-input p-0.5 text-muted transition-colors hover:bg-surface-hover hover:text-text"
          >
            {expanded ? <ChevronUp size={11} aria-hidden="true" /> : <ChevronDown size={11} aria-hidden="true" />}
            <span className="sr-only">{expanded ? t("conversation.quoteCardCollapse") : t("conversation.quoteCardExpand")}</span>
          </button>
        )}
      </div>
      {summary ? (
        <div className="mt-1">
          <WorkbenchQuoteSummary summary={summary} expanded={expanded} />
        </div>
      ) : (
        <div className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted">{text}</div>
      )}
    </div>
  );
}

export function renderTurn(turn: TurnPresentation, codeRunner: CodeRunner, actionTextByBlock?: Map<string, string>) {
  const actionText = turn.finalAgent ? actionTextByBlock?.get(turn.finalAgent.id) : undefined;
  return <ConversationTurn key={turn.id} turn={turn} codeRunner={codeRunner} actionText={actionText} />;
}

export function renderBlocks(blocks: ThreadBlock[], codeRunner: CodeRunner) {
  if (!Array.isArray(blocks)) return null;
  const turns = buildTurnPresentations(blocks);
  const actionTextByBlock = agentActionTextByTurns(turns);
  return turns.map((turn) => renderTurn(turn, codeRunner, actionTextByBlock));
}

const ConversationTurn = memo(function ConversationTurn({ turn, codeRunner, actionText }: { turn: TurnPresentation; codeRunner: CodeRunner; actionText?: string }) {
  const visibleAgent = turn.finalAgent ?? turn.provisionalAgent;
  const artifacts = useMemo(() => turn.artifacts.flatMap(block => block.artifacts), [turn.artifacts]);
  const text = parseSuggestions(visibleAgent?.parts.map(part => part.text).join("") ?? "").clean;
  const { numbering, body, bibliography, bibliographyKeys } = useMemo(() => {
    const sections = referenceSections(text);
    return { numbering: numberCitations(text, sections), ...splitReferenceSections(text, sections) };
  }, [text]);
  // References formed in this turn keep this turn's published versions, so a
  // reloaded history message reopens what it referenced, not what is newest now.
  const pinnedReferences = useMemo(() => artifacts.length ? pinnedReferenceMap(artifacts) : undefined, [artifacts]);
  const scope: MessageQuoteScope = { workspaceCwd: codeRunner.cwd, sessionId: codeRunner.sessionId };
  // A settled turn with both boundaries can report its own duration even when
  // nothing folded into the process trace.
  const showActivity = turn.active
    || turn.lifecycle === "aborted" || turn.lifecycle === "failed"
    || turn.activityBlocks.length > 0
    || (turn.lifecycle === "settled" && Boolean(turn.user && turn.finalAgent));
  const reviewable = turn.lifecycle === "settled" && turn.finalAgent?.durableMessageId && !turn.finalAgent.partial
    && (text.length >= 1200 || numbering.sources.length > 0 || artifacts.length > 0);
  const reviewTurnId = turn.finalAgent?.runId ?? turn.finalAgent?.turnId;
  return (
    <div data-thread-block-ids={turnBlockIds(turn).join(" ")} className="flex flex-col gap-0 scroll-mt-4">
      {turn.user && <UserMessage block={turn.user} scope={scope} />}
      {showActivity && <AgentActivity blocks={turn.activityBlocks} lifecycle={turn.lifecycle} cwd={codeRunner?.cwd} hasFinalAnswer={Boolean(turn.finalAgent)} turnStartedAt={turn.startedAt ?? turn.user?.timestamp} turnEndedAt={turn.endedAt ?? turn.finalAgent?.timestamp} part={isLiveLifecycle(turn.lifecycle) ? "content" : "both"} />}
      {visibleAgent && <AgentMessage key={visibleAgent.id} block={visibleAgent} text={text} body={body} numbering={numbering} codeRunner={codeRunner} pinnedReferences={pinnedReferences} scope={scope} />}
      {(turn.active || turn.activityBlocks.length > 0) && isLiveLifecycle(turn.lifecycle) && <AgentActivity blocks={turn.activityBlocks} lifecycle={turn.lifecycle} cwd={codeRunner?.cwd} hasFinalAnswer={Boolean(turn.finalAgent)} turnStartedAt={turn.startedAt ?? turn.user?.timestamp} part="status" />}
      {turn.systemBlocks.map((block) => <SystemBlock key={block.id} block={block} pinnedReferences={pinnedReferences} />)}
      <TurnFooter key={`footer-${visibleAgent?.id ?? turn.id}`} artifacts={artifacts} cwd={codeRunner.cwd}
        text={text} numbering={numbering} bibliography={bibliography} bibliographyKeys={bibliographyKeys}
        codeRunner={codeRunner} pinnedReferences={pinnedReferences} streaming={Boolean(visibleAgent?.partial)}
        probeText={turn.finalAgent ? text : ""} actionText={visibleAgent?.partial ? undefined : actionText}
        timestamp={visibleAgent?.timestamp}
        quote={visibleAgent && text ? { blockId: visibleAgent.id, role: "agent", ...scope, messageText: text } : undefined} />
      {reviewable && codeRunner.cwd && codeRunner.sessionId && turn.finalAgent && <TurnScienceReview
        key={turn.finalAgent.id} cwd={codeRunner.cwd} sessionId={codeRunner.sessionId}
        turnId={reviewTurnId} messageId={turn.finalAgent.durableMessageId} />}
      {turn.activityBlocks.map(block=>block.kind==="tool"&&block.status==="done"&&(block.tool==="workbench_create"||block.tool==="workbench_patch")&&codeRunner.cwd
        ?<WorkbenchCard key={block.id} cwd={codeRunner.cwd} input={block.input} output={block.output}/>:null)}

    </div>
  );
});

function UserMessage({ block, scope }: { block: UserMessageBlock; scope: MessageQuoteScope }) {
  const { t } = useTranslation();
  const sendPrompt = useRuntimeStore((state) => state.sendPrompt);
  const visibleText = visibleUserMessage(block.text);
  const references = referencesFromMessage(block.text);
  const copyText = visibleText || references.map((reference) => reference.path).join("\n");
  const selection = useMessageSelection({ blockId: block.id, role: "user", ...scope }, visibleText);
  const quoted = quotedMessagesFromMessage(block.text);
  return (
    <div id={messageAnchorId({ blockId: block.id, role: "user" })} className="msg-enter group/message ml-auto flex max-w-[min(var(--user-message-width),82%)] scroll-mt-4 flex-col items-end gap-1">
      {/* The quote is part of the sent message, so it stays readable here: what
          the model received is what the transcript shows. */}
      {quoted.map((item, index) => item.role === "workbench" ? (
        <WorkbenchQuotedMessage key={index} text={item.text} />
      ) : (
        <div key={index} className="max-w-full rounded-input border-l-2 border-accent/40 bg-surface-2/60 px-2 py-1 text-left">
          <div className="text-[10px] text-accent">
            {item.role === "user" ? t("conversation.quoteCardFromUser") : t("conversation.quoteCardFromAgent")}
            {" · "}
            {item.kind === "selection" ? t("conversation.quoteCardSelection") : t("conversation.quoteCardMessage")}
          </div>
          <div className="mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted">{item.text}</div>
        </div>
      ))}
      {block.images && block.images.length > 0 && <div className="flex max-w-full flex-wrap justify-end gap-2" aria-label={t("conversation.attachment")}>
        {block.images.map((image, index) => <img key={`${image.mimeType}-${index}`} src={`data:${image.mimeType};base64,${image.data}`} alt={`Attachment ${index + 1}`} className="max-h-64 max-w-full rounded-input border border-border object-contain" />)}
      </div>}
      {visibleText && <div ref={selection.ref} className="ui-user-message rounded-bubble rounded-br-small px-4 py-2.5 text-ui-body leading-relaxed text-text whitespace-pre-wrap">{visibleText}</div>}
      {selection.selection && <MessageSelectionQuoteMenu selection={selection.selection} onQuote={selection.quote} />}
      {references.length > 0 && <div className="flex flex-wrap justify-end gap-1.5" aria-label={t("conversation.referencedContext")}>
        {references.map((reference) => reference.imageRegion ? <button key={reference.path} type="button"
          aria-label={t("conversation.openImageRegion")}
          className="rounded-input border border-accent/20 p-1"
          onClick={() => useUiStore.getState().openInspector({ variant: "file", cwd: scope.workspaceCwd, path: reference.path, filename: reference.name })}>
          <img src={previewUrl(reference.path, "workspace", scope.workspaceCwd)} alt="" className="h-10 w-14 rounded object-contain" />
        </button> : <span key={`${reference.isDir ? "folder" : "file"}-${reference.path}`} className="flex max-w-full items-center gap-1 rounded-input border border-accent/20 bg-accent/5 px-2 py-1 font-mono text-[10px] text-muted" title={reference.path}>
          {reference.isDir ? <FolderOpen size={10} /> : <File size={10} />}
          <span className="truncate">{reference.path}</span>
        </span>)}
      </div>}
      {block.deliveryStatus === "rejected" && block.client_message_id && <button type="button" onClick={() => { void sendPrompt(block.text, block.client_message_id).catch(() => undefined); }} className="text-[10px] text-accent hover:underline">{t("conversation.promptDelivery.retrySameRequest")}</button>}
      <MessageActions text={copyText} timestamp={block.timestamp} align="right" quote={visibleText ? { blockId: block.id, role: "user", ...scope, messageText: visibleText } : undefined} />
    </div>
  );
}

function AgentMessage({ block, text, body, numbering, codeRunner, pinnedReferences, scope }: { block: AgentMessageBlock; text: string; body: string; numbering: ReturnType<typeof numberCitations>; codeRunner?: CodeRunner; pinnedReferences?: ReadonlyMap<string, PublishedReference>; scope: MessageQuoteScope }) {
  const selection = useMessageSelection({ blockId: block.id, role: "agent", ...scope }, text);
  if (!text) return null;
  return <div className="group/message" id={messageAnchorId({ blockId: block.id, role: "agent" })}>
    <CitationNumberingProvider numbering={numbering}>
      {body && <div ref={selection.ref} data-streaming={block.partial ? "true" : undefined} className={cn(block.partial && "md-streaming-active")}><MarkdownViewer variant="chat" codeRunner={codeRunner} mode={block.partial ? "streaming" : "final"} pinnedReferences={pinnedReferences}>{body}</MarkdownViewer></div>}
    </CitationNumberingProvider>
    {selection.selection && <MessageSelectionQuoteMenu selection={selection.selection} onQuote={selection.quote} />}
  </div>;
}

/** Viewport anchor for the live selection. Kept inside the window so the action
 *  never lands half off screen; jsdom reports a zero rect, and a fixed fallback
 *  keeps the menu mountable in tests. */
function selectionAnchor(): { top: number; left: number } {
  const live = window.getSelection();
  const range = live && live.rangeCount > 0 ? live.getRangeAt(0) : null;
  const rect = range && typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
  // Anchor above the selection and keep the action inside the viewport.
  const top = Math.max((rect?.top ?? 40) - 6, 34);
  const left = Math.min(Math.max(rect ? rect.left + rect.width / 2 : 56, 56), Math.max(window.innerWidth - 56, 56));
  return { top, left };
}

/** Selected text inside one message, plus the quote action for it. The menu is
 *  rendered by the caller, so a click can never reach the composer. */
function useMessageSelection(source: MessageQuoteSource, messageText: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<MessageSelectionAnchor | null>(null);
  const serial = useRef(0);
  const selectedText = useRef<string | null>(null);
  const setQuote = useMessageQuoteStore((state) => state.setQuote);
  useEffect(() => {
    const onChange = () => {
      const element = ref.current;
      const selected = element ? selectedTextWithin(element) : null;
      if (!selected) {
        selectedText.current = null;
        setSelection((previous) => previous === null ? previous : null);
        return;
      }
      if (selectedText.current !== selected) {
        selectedText.current = selected;
        serial.current += 1;
      }
      const at = selectionAnchor();
      setSelection((previous) => previous && previous.serial === serial.current && previous.top === at.top && previous.left === at.left ? previous : { text: selected, serial: serial.current, ...at });
    };
    // Scrolling leaves the selection alone but moves its rect, so the fixed menu
    // must re-anchor instead of drifting over whatever scrolled under it. Scroll
    // does not bubble, hence the capture phase.
    const onMove = () => {
      const live = window.getSelection();
      if (!live || live.rangeCount === 0 || live.isCollapsed) return;
      setSelection((previous) => {
        if (!previous) return previous;
        const at = selectionAnchor();
        return at.top === previous.top && at.left === previous.left ? previous : { ...previous, ...at };
      });
    };
    document.addEventListener("selectionchange", onChange);
    window.addEventListener("resize", onMove);
    document.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("selectionchange", onChange);
      document.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, []);
  const quote = () => {
    const built = buildMessageQuote({ source, messageText, selection: selection?.text });
    if (built) setQuote(built);
    setSelection(null);
  };
  return { ref, selection, quote };
}

function SystemBlock({ block, pinnedReferences }: { block: ThreadBlock; pinnedReferences?: ReadonlyMap<string, PublishedReference> }) {
  if (block.kind === "status-line") return block.level === "error" || block.path ? <StatusLine block={block} pinnedReferences={pinnedReferences} /> : null;
  return null;
}

function StatusLine({ block, pinnedReferences }: { block: StatusLineBlock; pinnedReferences?: ReadonlyMap<string, PublishedReference> }) {
  const openInspector = useUiStore((state) => state.openInspector);
  const cwd = useRuntimeStore((state) => state.cwd);
  const tone = block.level === "error" ? "text-error-text" : block.level === "done" ? "text-ok-text" : "text-muted";
  if (block.path) {
    // A published reference opens the version its own turn reported; the live
    // file only shows for paths that were never published.
    const open = () => { void pinnedFileInspector(block.path!, undefined, "workspace", cwd, pinnedReferences?.get(normalizeArtifactPath(block.path!))).then((inspector) => openInspector(inspector)); };
    return <button type="button" onClick={open} className={cn("flex items-center gap-2 text-xs hover:underline", tone)}>{block.text}</button>;
  }
  return <div className={cn("flex items-center gap-2 text-xs", tone)}>{block.level === "info" && <Loader2 size={14} className="animate-spin text-accent" />}{block.text}</div>;
}
