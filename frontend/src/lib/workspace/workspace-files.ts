import { apiRequest } from "../client/api";
import { openJsonEventStream } from "../client/event-stream";
import { queryClient } from "../client/query-client";

export interface FileListEntry {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
  modified?: number;
}

export const SIDEBAR_FILE_LIMIT = 30;

export interface Breadcrumb { name: string; path: string }
export interface WorkspaceGitLineStats { additions: number; deletions: number }
export interface WorkspaceGitStatus {
  repository: boolean;
  entries: Record<string, string>;
  stats: Record<string, WorkspaceGitLineStats>;
}
export interface WorkspaceFileEvent { type: "rename" | "change"; path: string }

interface FileEventSubscription {
  connected: boolean;
  listeners: Set<(event: WorkspaceFileEvent | null, connected: boolean) => void>;
  close: () => void;
}
const fileEventSubscriptions = new Map<string, FileEventSubscription>();

function createFileEventSubscription(cwd: string): FileEventSubscription {
  const subscription: FileEventSubscription = { connected: false, listeners: new Set(), close: () => {} };
  const notify = (event: WorkspaceFileEvent | null) => {
    for (const listener of subscription.listeners) listener(event, subscription.connected);
  };
  subscription.close = openJsonEventStream<WorkspaceFileEvent>(`/api/files/events?cwd=${encodeURIComponent(cwd)}`, {
    onMessage: (event) => notify(event),
    onOpen: ({ reconnect, resumed }) => { if (reconnect || resumed) notify({ type: "change", path: "" }); },
    onResume: () => notify({ type: "change", path: "" }),
    onConnectionChange: (connected) => { subscription.connected = connected; notify(null); },
    closeOnError: false,
    pauseWhenHidden: true,
  });
  return subscription;
}

export function subscribeWorkspaceFileEvents(
  cwd: string,
  listener: (event: WorkspaceFileEvent | null, connected: boolean) => void,
): () => void {
  if (typeof EventSource === "undefined") return () => {};
  let subscription = fileEventSubscriptions.get(cwd);
  if (!subscription) {
    subscription = createFileEventSubscription(cwd);
    fileEventSubscriptions.set(cwd, subscription);
  }
  subscription.listeners.add(listener);
  listener(null, subscription.connected);
  return () => {
    subscription?.listeners.delete(listener);
    if (subscription?.listeners.size === 0) {
      subscription.close();
      if (fileEventSubscriptions.get(cwd) === subscription) fileEventSubscriptions.delete(cwd);
    }
  };
}

export const workspaceFilesKey = (...selector: string[]) => ["workspace-files", ...selector];
const directoryKey = (cwd: string, subdir: string) => workspaceFilesKey(cwd, "directory", subdir);
const gitStatusKey = (cwd: string) => workspaceFilesKey(cwd, "git-status");

// Sort at the directory level, not after flattening the tree. Natural sorting
// keeps file2 before file10 regardless of the API/fixture enumeration order.
const fileNameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function sortFileEntries<T extends Pick<FileListEntry, "name" | "isDir">>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) =>
    Number(right.isDir) - Number(left.isDir) || fileNameOrder.compare(left.name, right.name),
  );
}

// The tree and composer share listings. Only the composer's navigation needs breadcrumbs.
export const workspaceFilesQuery = (cwd: string, subdir: string) => ({
  queryKey: [...directoryKey(cwd, subdir), "entries"],
  queryFn: async () => {
    const params = new URLSearchParams({ cwd, metadata: "false" });
    if (subdir) params.set("subdir", subdir);
    const entries = await apiRequest<FileListEntry[]>(`/api/files?${params}`);
    return { entries: sortFileEntries(entries) };
  },
});

export const workspaceBreadcrumbsQuery = (cwd: string, subdir: string) => ({
  queryKey: [...directoryKey(cwd, subdir), "breadcrumbs"],
  queryFn: () => apiRequest<Breadcrumb[]>(`/api/files/breadcrumbs?cwd=${encodeURIComponent(cwd)}&subdir=${encodeURIComponent(subdir)}`),
});

export const workspaceFiles = {
  invalidate(cwd?: string, subdir?: string): void {
    const queryKey = cwd === undefined ? workspaceFilesKey()
      : subdir === undefined ? workspaceFilesKey(cwd)
      : directoryKey(cwd, subdir);
    void queryClient.invalidateQueries({ queryKey });
  },

  invalidateGitStatus(cwd: string): void {
    const queryKey = gitStatusKey(cwd);
    void queryClient.cancelQueries({ queryKey });
    void queryClient.invalidateQueries({ queryKey });
  },

  async directory(cwd: string, subdir = "", signal?: AbortSignal): Promise<{ entries: FileListEntry[] }> {
    // The shared request is never aborted by one observer leaving; the caller that
    // gave up simply stops caring about the result.
    const result = await queryClient.fetchQuery(workspaceFilesQuery(cwd, subdir));
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return result;
  },

  async refreshDirectory(cwd: string, subdir = "", signal?: AbortSignal): Promise<{ entries: FileListEntry[] }> {
    // Invalidate only this directory's cache entry, then re-read it. The default
    // 3s staleTime would otherwise serve a stale listing to callers that read
    // directly (no useQuery observer), so the invalidation must happen before
    // the fetch.
    this.invalidate(cwd, subdir);
    return this.directory(cwd, subdir, signal);
  },

  async search(cwd: string, query: string, signal?: AbortSignal): Promise<FileListEntry[]> {
    const params = new URLSearchParams({ cwd, q: query });
    return apiRequest<FileListEntry[]>(`/api/files/search?${params}`, { signal });
  },

  async gitStatus(cwd: string, signal?: AbortSignal): Promise<WorkspaceGitStatus> {
    const result = await queryClient.fetchQuery({
      queryKey: gitStatusKey(cwd),
      queryFn: ({ signal }) => apiRequest<WorkspaceGitStatus>(`/api/files/git-status?${new URLSearchParams({ cwd })}`, { signal }),
    });
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return result;
  },

  async sidebar(cwd: string, signal?: AbortSignal, recentPaths: readonly string[] = []): Promise<FileListEntry[]> {
    const { entries } = await this.directory(cwd, "", signal);
    // Reserve directory navigation first. Fill remaining slots with the newest
    // root uploads, then ordinary files, without exceeding the sidebar limit.
    const recent = new Map(recentPaths.slice(-SIDEBAR_FILE_LIMIT).map((path, index) => [path, index]));
    const visible = sortFileEntries(entries.filter((entry) => !entry.name.startsWith(".") || recent.has(entry.path)));
    const directories = visible.filter((entry) => entry.isDir);
    const uploaded = visible.filter((entry) => !entry.isDir && recent.has(entry.path))
      .sort((left, right) => recent.get(right.path)! - recent.get(left.path)!);
    const rest = visible.filter((entry) => !entry.isDir && !recent.has(entry.path));
    return sortFileEntries([...directories, ...uploaded, ...rest].slice(0, SIDEBAR_FILE_LIMIT));
  },

  async remove(cwd: string, path: string, options: { recursive?: boolean } = {}): Promise<void> {
    const params = new URLSearchParams({ cwd });
    if (options.recursive) params.set("recursive", "true");
    await apiRequest(`/api/files/${encodeURIComponent(path)}?${params}`, { method: "DELETE" });
    this.invalidate();
  },

  async mkdir(cwd: string, path: string, options: { exclusive?: boolean } = {}): Promise<void> {
    await apiRequest(`/api/files/mkdir?${new URLSearchParams({ cwd })}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, ...(options.exclusive ? { exclusive: true } : {}) }) });
    this.invalidate();
  },

  /** Create an empty file. A duplicate name answers 409 rather than truncating. */
  async createFile(cwd: string, path: string): Promise<void> {
    await apiRequest(`/api/files/create?${new URLSearchParams({ cwd })}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
    this.invalidate();
  },

  async rename(cwd: string, source: string, target: string): Promise<void> {
    await apiRequest(`/api/files/rename?${new URLSearchParams({ cwd })}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source, target }) });
    this.invalidate();
  },

  /** Reveal a workspace path in the OS file manager (Finder/Explorer/xdg). */
  async reveal(cwd: string, path: string): Promise<void> {
    await apiRequest(`/api/files/reveal?${new URLSearchParams({ cwd })}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
  },

  formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
  },
};
