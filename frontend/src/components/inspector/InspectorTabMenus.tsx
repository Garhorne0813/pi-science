import { useState, type RefObject } from "react";
import { Check, Copy, Files, LocateFixed, Pin, PinOff, X } from "lucide-react";
import { DropdownMenuDivider, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { Popover } from "@astryxdesign/core/Popover";
import { useTranslation } from "react-i18next";
import { copyTextToClipboard, useUiStore, type InspectorTab } from "@/lib/ui";
import { revealWorkspaceFile } from "@/lib/files";
import { Icon, IconButton } from "../ui/Icon";
import { AnchoredDropdownMenu } from "../ui/overlays/AnchoredDropdownMenu";
import { useFeedback } from "../feedback/feedback-context";

export interface TabMenuEntry extends InspectorTab {
  title: string;
}

function tabPath(tab: InspectorTab) {
  return "path" in tab.data ? tab.data.path : undefined;
}

export function OpenInspectorFiles({ tabs, activeId, onActivate, onCloseTab, onCloseMany }: {
  tabs: TabMenuEntry[];
  activeId: string;
  onActivate: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseMany: (action: () => void) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLocaleLowerCase();
  const results = tabs.filter((tab) => [tab.title, tabPath(tab)].some((value) => value?.toLocaleLowerCase().includes(query)));
  const label = t("inspector.filesCount", { total: tabs.length });
  const close = () => {
    setOpen(false);
    setFilter("");
  };
  const run = (action: () => void) => {
    close();
    action();
  };
  const controls = "rounded-input px-2 py-1.5 text-left text-ui-caption text-muted hover:bg-surface-hover hover:text-text disabled:opacity-40";

  return (
    <Popover isOpen={open} onOpenChange={(next) => next ? setOpen(true) : close()} width={336} padding={2}
      label={t("inspector.filesMenu")} placement="below" alignment="end"
      content={(
        <div className="flex min-w-0 flex-col gap-2">
          <input type="search" data-autofocus value={filter} onChange={(event) => setFilter(event.target.value)}
            aria-label={t("inspector.searchTabs")} placeholder={t("inspector.searchTabs")}
            className="w-full rounded-input border border-border bg-surface px-2 py-1.5 text-ui-label text-text" />
          <ul className="max-h-[min(42dvh,20rem)] overflow-auto">
            {results.map((tab) => {
              const path = tabPath(tab);
              const active = tab.id === activeId;
              return (
                <li key={tab.id} className="flex min-w-0 items-center gap-1">
                  <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-input p-2 text-left hover:bg-surface-hover"
                    aria-current={active || undefined} aria-label={path && path !== tab.title ? `${tab.title} (${path})` : tab.title} title={path} onClick={() => run(() => onActivate(tab.id))}>
                    {tab.pinned && <Icon icon={Pin} size="sm" className="shrink-0 text-accent" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui-label">{tab.title}</span>
                      {path && path !== tab.title && <span className="block truncate text-ui-caption text-muted">{path}</span>}
                    </span>
                    {active && <Icon icon={Check} size="sm" className="shrink-0 text-accent" />}
                  </button>
                  <IconButton icon={X} label={t("filePreview.closeTab", { filename: path ?? tab.title })} size="compact"
                    onClick={() => run(() => onCloseTab(tab.id))} />
                </li>
              );
            })}
            {!results.length && <li className="p-2 text-ui-label text-muted">{t("inspector.noMatchingTabs")}</li>}
          </ul>
          <div className="flex flex-wrap gap-1 border-t border-border pt-1">
            <button type="button" className={controls} disabled={!tabs.some((tab) => tab.id !== activeId && !tab.pinned)}
              onClick={() => run(() => onCloseMany(() => useUiStore.getState().closeOtherInspectorTabs(activeId)))}>{t("inspector.closeOtherTabs")}</button>
            {tabs.some((tab) => tab.pinned) && (
              <button type="button" className={controls} disabled={tabs.every((tab) => tab.pinned)}
                onClick={() => run(() => onCloseMany(useUiStore.getState().closeUnpinnedInspectorTabs))}>{t("inspector.closeUnpinnedTabs")}</button>
            )}
            <button type="button" className={controls} onClick={() => run(() => onCloseMany(useUiStore.getState().closeAllInspectorTabs))}>{t("inspector.closeAllTabs")}</button>
          </div>
        </div>
      )}>
      {(props) => (
        <button {...props} type="button" title={label} aria-label={label}
          className="preview-action preview-touch-control tabular-nums">
          <Icon icon={Files} />
          <span aria-hidden="true">{tabs.length}</span>
        </button>
      )}
    </Popover>
  );
}

export function InspectorTabContextMenu({ tab, tabs, anchorRef, cwd, onClose }: {
  tab: TabMenuEntry;
  tabs: TabMenuEntry[];
  anchorRef: RefObject<HTMLElement | null>;
  cwd?: string;
  onClose: (restoreFocus: boolean) => void;
}) {
  const { t } = useTranslation();
  const { toast } = useFeedback();
  const path = tabPath(tab);
  const data = tab.data;
  const workspacePath = (data.variant === "file" || data.variant === "notebook-file") && data.root === "workspace";
  const fileCwd = ("cwd" in data && data.cwd) || cwd;
  const ui = useUiStore.getState();

  return (
    <AnchoredDropdownMenu anchorRef={anchorRef} focusMode="first" ariaLabel={tab.title} alignment="start" onClose={onClose}>
      <DropdownMenuItem icon={<Icon icon={tab.pinned ? PinOff : Pin} />}
        label={t(tab.pinned ? "inspector.unpinTab" : "inspector.pinTab")} onClick={() => ui.toggleInspectorTabPin(tab.id)} />
      {path && <DropdownMenuItem icon={<Icon icon={Copy} />} label={t("files.copyPath")} onClick={() => {
        void copyTextToClipboard(path).then((copied) => toast(t(copied ? "files.copied" : "files.copyFailed"), copied ? "success" : "error"));
      }} />}
      {path && workspacePath && fileCwd && <DropdownMenuItem icon={<Icon icon={LocateFixed} />} label={t("files.revealInTree")}
        onClick={() => revealWorkspaceFile(fileCwd, path)} />}
      <DropdownMenuDivider />
      <DropdownMenuItem icon={<Icon icon={X} />} label={t("inspector.closeCurrentTab")} onClick={() => ui.closeInspectorTab(tab.id)} />
      <DropdownMenuItem label={t("inspector.closeOtherTabs")} isDisabled={!tabs.some((entry) => entry.id !== tab.id && !entry.pinned)}
        onClick={() => ui.closeOtherInspectorTabs(tab.id)} />
      {tabs.some((entry) => entry.pinned) && <DropdownMenuItem label={t("inspector.closeUnpinnedTabs")} isDisabled={tabs.every((entry) => entry.pinned)}
        onClick={ui.closeUnpinnedInspectorTabs} />}
      <DropdownMenuItem label={t("inspector.closeAllTabs")} onClick={ui.closeAllInspectorTabs} />
    </AnchoredDropdownMenu>
  );
}
