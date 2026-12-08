import { useRef, useState } from "react";
import { Check, ChevronDown, Download, X } from "lucide-react";
import type { ArtifactInspector as ArtifactInspectorT, ArtifactTab } from "../../types/thread";
import { useScrollMemory } from "@/lib/ui";
import { cn } from "@/lib/ui";
import { CodeViewer } from "@/components/code-viewer/CodeViewer";
import { resolveArtifactContent } from "@/lib/artifacts";
import { saveTextWithFeedback } from "@/lib/shared/download";
import { Icon, IconButton } from "@/components/ui/Icon";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { FileToolbar } from "./PreviewFrame";
import { useTranslation } from "react-i18next";

const TABS: Array<{ id: ArtifactTab; labelKey: string }> = [
  { id: "code", labelKey: "artifact.tabs.code" },
  { id: "log", labelKey: "artifact.tabs.log" },
  { id: "messages", labelKey: "artifact.tabs.messages" },
  { id: "environment", labelKey: "artifact.tabs.environment" },
  { id: "review", labelKey: "artifact.tabs.review" },
];

export function ArtifactInspector({
  data,
  onClose,
  controls,
  compactHeader = false,
}: {
  data: ArtifactInspectorT;
  onClose: () => void;
  /** Pane-level header buttons (e.g. maximize), rendered before Close. */
  controls?: React.ReactNode;
  compactHeader?: boolean;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ArtifactTab>("code");
  const [versionIdx, setVersionIdx] = useState(() =>
    Math.max(
      0,
      data.versions.findIndex(
        (version) => version.id === data.activeVersion || version.label === data.activeVersion,
      ),
    ),
  );

  const selectedVersion = Math.min(versionIdx, Math.max(0, data.versions.length - 1));
  const activeVersion = data.versions[selectedVersion];
  const activeKey = activeVersion?.id ?? activeVersion?.label ?? data.activeVersion;
  const activeLabel = activeVersion?.label ?? activeVersion?.id ?? data.activeVersion;
  const content = resolveArtifactContent(data, activeKey);
  const scriptName = data.filename ?? data.title;

  // Viewing position per artifact tab, restored when reopened.
  const scrollRef = useRef<HTMLDivElement>(null);
  const onScroll = useScrollMemory(scrollRef, `artifact:${data.title}:${tab}`);

  return (
    <div className="flex h-full flex-col">
      <FileToolbar>
        {!compactHeader && <span className="min-w-0 truncate text-sm font-medium text-text">{data.title}</span>}
        {data.versions.length > 1 ? (
          <DropdownMenu menuWidth={172} renderTrigger={(props) => (
            <button {...props} type="button" aria-label={t("inspector.artifactVersion", { version: activeLabel })}
              className="preview-action max-w-[50%] px-2">
              <span className="truncate">{activeLabel}</span><Icon icon={ChevronDown} size={12} className="shrink-0" />
            </button>
          )}>
            {data.versions.map((version, index) => (
              <DropdownMenuItem key={version.id ?? version.label ?? index} label={version.label ?? version.id ?? t("inspector.artifactVersion", { version: index + 1 })}
                aria-current={index === selectedVersion || undefined} endContent={index === selectedVersion && <Icon icon={Check} />}
                onClick={() => setVersionIdx(index)} />
            ))}
          </DropdownMenu>
        ) : <span className="min-w-0 truncate text-ui-caption text-muted">{activeLabel}</span>}
        <div className="min-w-0 flex-1" />
        <IconButton icon={Download} label={t("artifact.downloadScript")} className="preview-touch-control"
          onClick={() => void saveTextWithFeedback(content.code, scriptName)} />
        {controls}
        {!compactHeader && <IconButton icon={X} label={t("common.close")} onClick={onClose} />}
      </FileToolbar>

      <nav className="flex items-center gap-4 overflow-x-auto border-b border-border px-4">
        {TABS.map(({ id, labelKey }) => (
          <button
            key={id}
            onClick={() => setTab(id)}
            className={cn(
              "flex shrink-0 items-center gap-1 border-b-2 py-2.5",
              tab === id
                ? "border-accent text-text"
                : "border-transparent text-muted hover:text-text",
            )}
          >
            <span className="text-ui-label">{t(labelKey)}</span>
            {id === "review" && content.reviewPassed && <Check size={13} className="text-ok-text" />}
          </button>
        ))}
      </nav>

      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto p-4">
        {tab === "code" && (
          <div className="space-y-3">
            {(data.inputs ?? []).length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted">{t("artifact.inputs")}</span>
                {(data.inputs ?? []).map((f) => (
                  <span
                    key={f}
                    className="rounded-input bg-surface-2 px-2 py-1 font-mono text-xs text-text ring-1 ring-border"
                  >
                    {f}
                  </span>
                ))}
              </div>
            )}
            <CodeViewer code={content.code} language={data.language} startLine={data.codeStartLine} />
          </div>
        )}
        {tab === "log" && <Pre text={content.executionLog ?? "No execution log"} />}
        {tab === "messages" && (
          <ul className="space-y-2">
            {(content.messages ?? []).map((m, i) => (
              <li key={i} className="rounded-input bg-surface-2 px-3 py-2 text-sm text-text">
                {m}
              </li>
            ))}
            {(content.messages ?? []).length === 0 && (
              <li className="text-sm text-muted">{"No messages"}</li>
            )}
          </ul>
        )}
        {tab === "environment" && <Pre text={content.environment ?? "No environment info"} />}
        {tab === "review" &&
          (content.reviewPassed ? (
            <div className="flex items-center gap-2 text-sm text-ok-text">
              <Check size={16} /> {`Review passed (${activeLabel})`}
            </div>
          ) : (
            <div className="text-sm text-muted">{`Review not passed (${activeLabel})`}</div>
          ))}
      </div>
    </div>
  );
}

function Pre({ text }: { text: string }) {
  return (
    <pre className="whitespace-pre-wrap rounded-input border border-border bg-surface-2 p-3 font-mono text-[12.5px] text-text">
      {text}
    </pre>
  );
}
