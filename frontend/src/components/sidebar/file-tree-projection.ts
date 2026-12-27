import { sortFileEntries } from "../../lib/workspace";
import type { FileListEntry } from "../../lib/workspace/workspace-files";

export interface DirState {
  entries: FileListEntry[];
  loading: boolean;
  error: string | null;
}
export interface TreeEntry extends FileListEntry {
  depth: number;
  displayName?: string;
  compactRootPath?: string;
}

function filterFileTreeEntries(
  items: readonly FileListEntry[],
  fileType: "all" | "notebook",
  changed: { has(path: string): boolean } | undefined,
) {
  return items.filter(
    (entry) =>
      (fileType === "all" || entry.isDir || entry.name.toLowerCase().endsWith(".ipynb")) &&
      (!changed || changed.has(entry.path)),
  );
}

export function projectFileTree({
  entries,
  fileType,
  folderStates,
  changedPaths,
  openFolders,
  fullTreeMode,
  searchResults,
}: {
  entries: readonly FileListEntry[];
  fileType: "all" | "notebook";
  folderStates: ReadonlyMap<string, DirState>;
  changedPaths?: { has(path: string): boolean };
  openFolders: ReadonlySet<string>;
  fullTreeMode: boolean;
  searchResults?: readonly FileListEntry[];
}): TreeEntry[] {
  const visibleItems = (items: readonly FileListEntry[]) =>
    filterFileTreeEntries(items, fileType, changedPaths);
  if (searchResults) return visibleItems(searchResults).map((entry) => ({ ...entry, depth: 0 }));
  const seen = new Set<string>();
  const build = (items: readonly FileListEntry[], depth: number): TreeEntry[] => {
    const row: TreeEntry[] = [];
    // Directories first in each level; sorting the flattened result would break nesting.
    for (const entry of sortFileEntries(visibleItems(items))) {
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      let displayed = entry;
      let displayName = entry.name;
      if (fullTreeMode && entry.isDir && openFolders.has(entry.path)) {
        for (let compactDepth = 0; compactDepth < 12; compactDepth += 1) {
          const state = folderStates.get(displayed.path);
          const children =
            state && !state.loading && !state.error ? visibleItems(state.entries) : [];
          const child =
            children.length === 1 && children[0]?.isDir && openFolders.has(children[0].path)
              ? children[0]
              : null;
          if (!child) break;
          seen.add(child.path);
          displayed = child;
          displayName += `/${child.name}`;
        }
      }
      row.push({
        ...displayed,
        depth,
        displayName,
        compactRootPath: displayed.path === entry.path ? undefined : entry.path,
      });
      if (displayed.isDir && openFolders.has(displayed.path)) {
        const state = folderStates.get(displayed.path);
        if (state && !state.loading && !state.error) row.push(...build(state.entries, depth + 1));
      }
    }
    return row;
  };
  return build(entries, 0);
}
