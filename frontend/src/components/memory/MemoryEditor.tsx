import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import type { MemoryContent, MemoryRecord } from "@pi-science/contracts";
import { useFeedback } from "../feedback/feedback-context";
import { workspaceFiles } from "../../lib/workspace";
import { MemorySources } from "./MemorySources";
import { memoryButton, memoryInput, memoryPrimary } from "./memory-ui";

const kinds = [
  "preference",
  "workflow",
  "environment",
  "reference",
  "observation",
  "finding",
  "decision",
] as const;

export type MemoryDraft = Omit<MemoryContent, "pinned"> & { pinned?: boolean };

export function MemoryEditor({
  record,
  cwd,
  projectId,
  busy,
  save,
  cancel,
}: {
  record?: MemoryRecord;
  cwd: string;
  projectId?: string;
  busy: boolean;
  save: (content: MemoryDraft) => void;
  cancel: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useFeedback();
  const id = useId();
  const [body, setBody] = useState(record?.body ?? "");
  const [title, setTitle] = useState(record?.title ?? "");
  const [scope, setScope] = useState<MemoryContent["scope"]>(record?.scope ?? "project");
  const [kind, setKind] = useState<MemoryContent["kind"]>(record?.kind ?? "reference");
  const [pinned, setPinned] = useState(false);
  const [sources, setSources] = useState(record?.sources ?? []);
  const [fileQuery, setFileQuery] = useState("");
  const files = useQuery({
    queryKey: ["memory", cwd, "source-files", fileQuery],
    queryFn: ({ signal }) => workspaceFiles.search(cwd, fileQuery.trim(), signal),
    enabled: fileQuery.trim().length >= 2,
  });
  async function dismiss() {
    if (busy) return;
    const dirty = body !== (record?.body ?? "") || title !== (record?.title ?? "") ||
      scope !== (record?.scope ?? "project") || kind !== (record?.kind ?? "reference") ||
      pinned || JSON.stringify(sources) !== JSON.stringify(record?.sources ?? []);
    if (!dirty || await confirm({
      title: t("memory.unsavedChanges"),
      message: t("memory.discardDraft"),
      confirmLabel: t("common.discard"),
      destructive: true,
    })) cancel();
  }

  const submit = () => {
    if (!body.trim() || busy) return;
    save({
      title: title.trim() || body.trim().split(/\r?\n/, 1)[0]!.slice(0, 200),
      body: body.trim(),
      scope,
      kind,
      ...(!record ? { pinned } : {}),
      sources,
      evidenceLevel:
        record?.evidenceLevel ??
        (kind === "finding" || kind === "observation" ? "observed" : "user_stated"),
    });
  };
  return (
    <form
      className={
        record ? "space-y-3 p-4" : "space-y-3 rounded-card border border-border bg-surface-raised p-4"
      }
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          void dismiss();
        }
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          submit();
        }
      }}
    >
      <label className="block text-ui-label" htmlFor={id + "-body"}>
        {t("memory.body")}
      </label>
      <textarea
        id={id + "-body"}
        className={memoryInput + " min-h-24"}
        autoFocus
        value={body}
        onChange={(event) => setBody(event.target.value)}
        maxLength={4000}
        required
      />
      <div className="grid gap-2 sm:grid-cols-2">
        <input
          className={memoryInput}
          aria-label={t("memory.optionalTitle")}
          placeholder={t("memory.optionalTitle")}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
        />
        <select
          aria-label={t("memory.scope")}
          className={memoryInput}
          value={scope}
          onChange={(event) => setScope(event.target.value as MemoryContent["scope"])}
        >
          <option value="project">{t("memory.currentProject")}</option>
          <option value="profile">{t("memory.allProjects")}</option>
        </select>
      </div>
      <details className="space-y-2 text-ui-label">
        <summary className="cursor-pointer text-muted">{t("memory.advanced")}</summary>
        {!record && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={pinned}
              onChange={(event) => setPinned(event.target.checked)}
            />
            {t("memory.pin")}
          </label>
        )}
        <label className="block">
          {t("memory.kind")}
          <select
            className={memoryInput}
            value={kind}
            onChange={(event) => setKind(event.target.value as MemoryContent["kind"])}
          >
            {kinds.map((value) => (
              <option key={value} value={value}>
                {t(`memory.kindLabel.${value}`)}
              </option>
            ))}
          </select>
        </label>
        {sources.map((source, index) => (
          <div key={index} className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <MemorySources sources={[source]} cwd={cwd} projectId={projectId} />
            </div>
            <button
              type="button"
              className={memoryButton}
              onClick={() => setSources((items) => items.filter((_, i) => i !== index))}
            >
              {t("memory.removeSource")}
            </button>
          </div>
        ))}
        <input
          className={memoryInput}
          aria-label={t("memory.findSourceFile")}
          placeholder={t("memory.findSourceFile")}
          value={fileQuery}
          onChange={(event) => setFileQuery(event.target.value)}
        />
        {files.data
          ?.filter((file) => !file.isDir)
          .slice(0, 8)
          .map((file) => (
            <button
              key={file.path}
              type="button"
              className={memoryButton + " mr-2"}
              disabled={
                sources.length >= 20 ||
                sources.some((source) => source.kind === "file" && source.locator === file.path)
              }
              onClick={() => {
                setSources([...sources, { kind: "file", locator: file.path }]);
                setFileQuery("");
              }}
            >
              {file.path}
            </button>
          ))}
      </details>
      <div className="flex flex-wrap gap-2">
        <button className={memoryPrimary} type="submit" disabled={busy || !body.trim()}>
          {t("common.save")}
        </button>
        <button className={memoryButton} type="button" disabled={busy} onClick={() => void dismiss()}>
          {t("common.cancel")}
        </button>
      </div>
    </form>
  );
}
