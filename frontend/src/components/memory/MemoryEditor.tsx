import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import type { MemoryContent, MemoryRecord } from "@pi-science/contracts";
import { useFeedback } from "../feedback/feedback-context";
import { workspaceFiles } from "../../lib/workspace";
import { MemorySources } from "./MemorySources";
import { Button, inputClass } from "../ui/controls";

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
      <TextArea
        label={t("memory.body")}
        aria-label={t("memory.body")}
        width="100%"
        rows={4}
        hasAutoFocus
        value={body}
        onChange={setBody}
        htmlMaxLength={4000}
        isRequired
      />
      <div className="grid gap-2 sm:grid-cols-2">
        <input
          className={inputClass + " w-full"}
          aria-label={t("memory.optionalTitle")}
          placeholder={t("memory.optionalTitle")}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
        />
        <select
          aria-label={t("memory.scope")}
          className={inputClass + " w-full"}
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
            className={inputClass + " w-full"}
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
            <Button
              onClick={() => setSources((items) => items.filter((_, i) => i !== index))}
            >
              {t("memory.removeSource")}
            </Button>
          </div>
        ))}
        <TextInput
          type="search"
          label={t("memory.findSourceFile")}
          isLabelHidden
          placeholder={t("memory.findSourceFile")}
          width="100%"
          size="lg"
          value={fileQuery}
          onChange={setFileQuery}
        />
        {files.data
          ?.filter((file) => !file.isDir)
          .slice(0, 8)
          .map((file) => (
            <Button
              key={file.path}
              className="mr-2 max-w-full wrap-anywhere"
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
            </Button>
          ))}
      </details>
      <div className="flex flex-wrap gap-2">
        <Button primary type="submit" disabled={busy || !body.trim()}>
          {t("common.save")}
        </Button>
        <Button disabled={busy} onClick={() => void dismiss()}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}
