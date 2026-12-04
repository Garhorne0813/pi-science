import type { MemoryContent } from "@pi-science/contracts";
import { useTranslation } from "react-i18next";
import { MemorySources } from "./MemorySources";

const fields = [
  "title",
  "body",
  "scope",
  "kind",
  "pinned",
  "evidenceLevel",
  "sources",
  "status",
] as const;
type Candidate = MemoryContent & { status?: string; projectId?: string };
export function changedMemoryFields(current: Candidate, candidate: Candidate) {
  return fields.filter(
    (field) => JSON.stringify(current[field]) !== JSON.stringify(candidate[field]),
  );
}
/** A bounded contiguous edit marker. Exact full text is always retained. */
function EditText({ value, other, after }: { value: string; other: string; after: boolean }) {
  const parts = (text: string) => text.match(/\s+|[\p{Script=Han}]|[^\s\p{Script=Han}]+/gu) ?? [];
  const a = parts(value),
    b = parts(other);
  let prefix = 0,
    suffix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix++;
  const middle = a.slice(prefix, a.length - suffix).join("");
  return (
    <>
      {a.slice(0, prefix).join("")}
      {middle &&
        (after ? (
          <ins className="rounded bg-ok-fill/15 px-0.5 text-ok-text no-underline">{middle}</ins>
        ) : (
          <del className="rounded bg-error-fill/10 px-0.5 text-error-text">{middle}</del>
        ))}
      {suffix ? a.slice(a.length - suffix).join("") : ""}
    </>
  );
}
export function MemoryProposalDiff({
  current,
  candidate,
  cwd,
  onOpenSource,
}: {
  current?: Candidate;
  candidate: Candidate;
  cwd?: string;
  onOpenSource?: () => void;
}) {
  const { t } = useTranslation();
  if (!current) return <p role="alert">{t("memory.currentVersionUnavailable")}</p>;
  const changed = changedMemoryFields(current, candidate);
  const display = (
    field: (typeof fields)[number],
    item: Candidate,
    other: Candidate,
    after: boolean,
  ) => {
    if (field === "body") return <EditText value={item.body} other={other.body} after={after} />;
    if (field === "sources")
      return (
        <MemorySources
          sources={item.sources}
          cwd={cwd}
          projectId={item.projectId}
          onOpen={onOpenSource}
        />
      );
    if (field === "scope" || field === "kind" || field === "status" || field === "evidenceLevel")
      return t(`memory.${field === "evidenceLevel" ? "evidence" : field}Label.${item[field]}`);
    if (field === "pinned") return item.pinned ? t("memory.pinned") : "—";
    return item[field];
  };
  return changed.length ? (
    <div className="space-y-2 text-ui-caption">
      <div className="grid grid-cols-2 gap-3 font-semibold">
        <span>{t("memory.before")}</span>
        <span>{t("memory.after")}</span>
      </div>
      {changed.map((field) => (
        <div key={field} className="grid grid-cols-2 gap-3 border-t border-faint pt-2">
          <div className="min-w-0 whitespace-pre-wrap break-words">
            {display(field, current, candidate, false)}
          </div>
          <div className="min-w-0 whitespace-pre-wrap break-words">
            {display(field, candidate, current, true)}
          </div>
        </div>
      ))}
    </div>
  ) : (
    <p className="text-ui-caption text-muted">{t("memory.noContentChanges")}</p>
  );
}
