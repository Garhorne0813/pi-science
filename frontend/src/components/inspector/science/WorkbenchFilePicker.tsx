import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { scienceKind } from "@pi-science/contracts/viewers";
import { apiRequest } from "@/lib/client/api";

type Entry = { path: string; name: string; isDir: boolean };
export function WorkbenchFilePicker({ cwd, role, limit, onSelect, onCancel }: {
  cwd: string;
  role: "source" | "mapping" | "density";
  limit: number;
  onSelect: (paths: string[]) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [directory, setDirectory] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    const query = new URLSearchParams({ cwd, metadata: "false", ...(directory ? { subdir: directory } : {}) });
    void apiRequest<Entry[]>("/api/files?" + query, { signal: controller.signal }).then((items) => {
      if (!controller.signal.aborted) setEntries(items);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [cwd, directory, attempt]);
  const supported = (path: string) => role === "mapping" ? /\.json$/i.test(path) :
    role === "density" ? /\.(mrc|ccp4|map)$/i.test(path) :
    Boolean(scienceKind(path) || /\.(fa|faa|fasta|fna)$/i.test(path));
  return <div className="flex flex-col gap-2 rounded border border-border p-2">
    <div className="flex items-center justify-between gap-2">
      <span className="truncate" title={directory}>{directory || t("science.projectFiles")}</span>
      <Button variant="secondary" size="sm" label={t("science.parentFolder")} isDisabled={!directory} onClick={() => setDirectory(directory.split("/").slice(0, -1).join("/"))} />
    </div>
    {loading ? <span role="status">{t("common.loading")}</span> : failed ?
      <Button variant="secondary" size="sm" label={t("common.retry")} onClick={() => setAttempt((n) => n + 1)} /> :
      <div className="max-h-52 overflow-y-auto">
        {entries.filter((entry) => entry.isDir || supported(entry.path)).map((entry) =>
          entry.isDir ? <Button key={entry.path} size="sm" variant="ghost" label={entry.name} onClick={() => setDirectory(entry.path)} /> :
          <CheckboxInput key={entry.path} size="sm" label={entry.name} value={selected.includes(entry.path)}
            isDisabled={!selected.includes(entry.path) && selected.length >= limit}
            onChange={() => setSelected((items) => items.includes(entry.path) ? items.filter((path) => path !== entry.path) : [...items, entry.path])} />
        )}
      </div>}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" label={t("science.addSelected", { count: selected.length })} isDisabled={!selected.length} onClick={() => onSelect(selected)} />
      <Button size="sm" variant="secondary" label={t("science.continueEditing")} onClick={onCancel} />
    </div>
  </div>;
}
