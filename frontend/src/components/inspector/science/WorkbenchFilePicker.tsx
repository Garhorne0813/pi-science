import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUp, Check, ChevronRight, Folder, Search, X } from "lucide-react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Item } from "@astryxdesign/core/Item";
import { Spinner } from "@astryxdesign/core/Spinner";
import { TextInput } from "@astryxdesign/core/TextInput";
import { scienceKind } from "@pi-science/contracts/viewers";
import { apiRequest } from "@/lib/client/api";
import { cn } from "@/lib/ui";
import { Modal } from "@/components/ui/Modal";
import { ErrorState } from "@/components/ui/controls";
import { iconForFile } from "@/components/files/file-icon";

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
  const [query, setQuery] = useState("");
  const [showUnsupported, setShowUnsupported] = useState(false);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    const params = new URLSearchParams({ cwd, metadata: "false", ...(directory ? { subdir: directory } : {}) });
    void apiRequest<Entry[]>("/api/files?" + params, { signal: controller.signal }).then((items) => {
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
  const navigate = (path: string) => {
    setDirectory(path);
    setQuery("");
  };
  const toggle = (path: string) => {
    if (!supported(path)) return;
    setSelected((items) => {
      if (items.includes(path)) return items.filter((item) => item !== path);
      if (limit === 1) return [path];
      return items.length < limit ? [...items, path] : items;
    });
  };
  const segments = directory ? directory.split("/").filter(Boolean) : [];
  const normalizedQuery = query.trim().toLowerCase();
  const visible = entries
    .filter((entry) => entry.isDir || showUnsupported || supported(entry.path))
    .filter((entry) => !normalizedQuery || entry.name.toLowerCase().includes(normalizedQuery) || entry.path.toLowerCase().includes(normalizedQuery))
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  const title = role === "mapping"
    ? t("science.chooseMapping")
    : role === "density"
      ? t("science.chooseDensity")
      : t("science.chooseFiles");
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-ui-caption text-muted">
            {t("science.selectedCount", { n: selected.length, limit })}
          </span>
          <div className="flex items-center gap-2">
            <AstryxButton variant="secondary" size="sm" label={t("common.cancel")} onClick={onCancel} />
            <AstryxButton
              variant="primary"
              size="sm"
              label={t("science.addSelected", { count: selected.length })}
              isDisabled={!selected.length}
              onClick={() => onSelect(selected)}
            />
          </div>
        </div>
      }
    >
      <div className="flex min-w-0 flex-col gap-3 text-ui-label text-text">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="shrink-0">
            <IconButton
              size="sm"
              variant="ghost"
              icon={<ArrowUp size={14} aria-hidden="true" />}
              label={t("science.parentFolder")}
              isDisabled={!directory}
              onClick={() => navigate(segments.slice(0, -1).join("/"))}
            />
          </div>
          <nav aria-label={t("science.projectFiles")} title={directory || undefined} className="flex min-w-0 flex-wrap items-center gap-0.5">
            <AstryxButton
              size="sm"
              variant={directory ? "ghost" : "secondary"}
              label={t("science.projectFiles")}
              aria-current={directory ? undefined : "page"}
              onClick={() => { if (directory) navigate(""); }}
            />
            {segments.map((segment, index) => {
              const target = segments.slice(0, index + 1).join("/");
              const isLast = index === segments.length - 1;
              return (
                <span key={target} className="inline-flex min-w-0 items-center gap-0.5">
                  <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-muted" />
                  <AstryxButton
                    size="sm"
                    variant={isLast ? "secondary" : "ghost"}
                    label={segment}
                    aria-current={isLast ? "page" : undefined}
                    onClick={() => { if (!isLast) navigate(target); }}
                  />
                </span>
              );
            })}
          </nav>
        </div>
        <TextInput
          type="search"
          size="sm"
          label={t("science.filterFiles")}
          isLabelHidden
          hasClear
          value={query}
          placeholder={t("science.filterFiles")}
          startIcon={<Search size={13} aria-hidden="true" />}
          containerClassName="w-full"
          onChange={setQuery}
        />
        <div className="flex max-h-[42vh] min-h-44 flex-col overflow-y-auto rounded-card border border-border bg-surface p-1">
          {loading ? (
            <div className="flex min-h-44 flex-1 items-center justify-center py-8">
              <Spinner size="sm" shade="subtle" label={t("common.loading")} />
            </div>
          ) : failed ? (
            <div className="p-2">
              <ErrorState retry={() => setAttempt((n) => n + 1)} retryLabel={t("common.retry")} busy={loading}>
                {t("science.filesLoadFailed")}
              </ErrorState>
            </div>
          ) : visible.length === 0 ? (
            <div className="flex min-h-44 flex-1 items-center justify-center">
              <EmptyState
                isCompact
                title={normalizedQuery ? t("science.noMatchingFiles") : t("science.emptyFolder")}
              />
            </div>
          ) : (
            visible.map((entry) => {
              if (entry.isDir) {
                return (
                  <Item
                    key={entry.path}
                    density="compact"
                    label={entry.name}
                    labelLines={1}
                    startContent={<Folder size={15} className="shrink-0 text-muted" aria-hidden="true" />}
                    endContent={<ChevronRight size={13} className="shrink-0 text-muted" aria-hidden="true" />}
                    onClick={() => navigate(entry.path)}
                  />
                );
              }
              const isSupported = supported(entry.path);
              const isSelected = selected.includes(entry.path);
              const isDisabled = limit === 1
                ? !isSupported
                : !isSelected && (!isSupported || selected.length >= limit);
              const disabledMessage = !isSupported
                ? t("science.unsupportedFile")
                : t("science.selectionLimitReached", { limit });
              const glyph = iconForFile(entry.name);
              const Glyph = glyph.icon;
              if (limit === 1) {
                return (
                  <Item
                    key={entry.path}
                    density="compact"
                    label={entry.name}
                    labelLines={1}
                    isSelected={isSelected}
                    isDisabled={isDisabled}
                    startContent={<Glyph size={15} className={cn("shrink-0", glyph.tone)} aria-hidden="true" />}
                    endContent={isSelected ? <Check size={14} className="shrink-0 text-accent" aria-hidden="true" /> : undefined}
                    onClick={() => toggle(entry.path)}
                  />
                );
              }
              return (
                <div key={entry.path} className="px-1 py-0.5">
                  <CheckboxInput
                    size="sm"
                    width="100%"
                    label={entry.name}
                    labelIcon={<Glyph size={14} className={cn("shrink-0", glyph.tone)} aria-hidden="true" />}
                    value={isSelected}
                    isDisabled={isDisabled}
                    disabledMessage={isDisabled ? disabledMessage : undefined}
                    onChange={() => toggle(entry.path)}
                  />
                </div>
              );
            })
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CheckboxInput
            size="sm"
            label={t("science.showAllFiles")}
            value={showUnsupported}
            onChange={setShowUnsupported}
          />
        </div>
        {selected.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {selected.map((path) => (
              <AstryxButton
                key={path}
                size="sm"
                variant="secondary"
                label={t("science.removeFromSelection", { name: path })}
                onClick={() => setSelected((items) => items.filter((item) => item !== path))}
              >
                <span className="inline-flex max-w-full items-center gap-1.5">
                  <span className="max-w-44 truncate font-mono text-ui-caption">{path.split("/").pop() || path}</span>
                  <X size={11} aria-hidden="true" className="shrink-0 text-muted" />
                </span>
              </AstryxButton>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
