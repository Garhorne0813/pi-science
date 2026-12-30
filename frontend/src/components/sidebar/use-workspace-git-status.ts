import { useCallback, useEffect, useMemo, useState } from "react";
import { workspaceFiles, type WorkspaceGitLineStats } from "../../lib/workspace";
import { parentDir } from "../../lib/workspace/inline-file-edit";

function gitStatusPriority(status: string): number {
  if (status.includes("U")) return 5;
  if (status.includes("D")) return 4;
  if (status.includes("M") || status.includes("R")) return 3;
  if (status.includes("A") || status === "??") return 2;
  return 1;
}

function buildGitStatusIndex(statuses: Record<string, string>): Map<string, string> {
  const index = new Map<string, string>();
  const add = (path: string, status: string) => {
    const current = index.get(path);
    if (!current || gitStatusPriority(status) > gitStatusPriority(current)) index.set(path, status);
  };
  for (const [path, status] of Object.entries(statuses)) {
    add(path, status);
    let directory = parentDir(path);
    while (directory) {
      add(directory, status);
      directory = parentDir(directory);
    }
  }
  return index;
}

function buildGitStatsIndex(
  stats: Record<string, WorkspaceGitLineStats>,
): Map<string, WorkspaceGitLineStats> {
  const index = new Map<string, WorkspaceGitLineStats>();
  const add = (path: string, value: WorkspaceGitLineStats) => {
    const current = index.get(path) ?? { additions: 0, deletions: 0 };
    index.set(path, {
      additions: current.additions + value.additions,
      deletions: current.deletions + value.deletions,
    });
  };
  for (const [path, value] of Object.entries(stats)) {
    add(path, value);
    let directory = parentDir(path);
    while (directory) {
      add(directory, value);
      directory = parentDir(directory);
    }
  }
  return index;
}

export function gitStatusMarker(status: string): string {
  if (status === "??") return "?";
  return status.split("").find((character) => character !== " ") ?? "M";
}

export function gitStatusLabelKey(status: string): string {
  if (status === "??") return "files.gitUntracked";
  if (status.includes("U")) return "files.gitConflicted";
  if (status.includes("D")) return "files.gitDeleted";
  if (status.includes("R")) return "files.gitRenamed";
  if (status.includes("M")) return "files.gitModified";
  if (status.includes("A")) return "files.gitAdded";
  return "files.gitChanged";
}
export function useWorkspaceGitStatus(cwd: string, enabled: boolean) {
  const [gitRefresh, setGitRefresh] = useState(0);
  const [gitStatuses, setGitStatuses] = useState<Record<string, string>>({});
  const [gitStats, setGitStats] = useState<Record<string, WorkspaceGitLineStats>>({});
  const [gitRepository, setGitRepository] = useState(false);
  useEffect(() => {
    setGitStatuses({});
    setGitStats({});
    setGitRepository(false);
  }, [cwd]);

  const loadGitStatus = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const status = await workspaceFiles.gitStatus(cwd, signal);
        if (!signal?.aborted) {
          setGitRepository(status.repository);
          setGitStatuses(status.repository ? status.entries : {});
          setGitStats(status.repository ? status.stats : {});
        }
      } catch {
        // Keep the previous badges until a fresh response is available.
      }
    },
    [cwd],
  );

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void loadGitStatus(controller.signal);
    return () => controller.abort();
  }, [enabled, gitRefresh, loadGitStatus]);

  const gitStatusIndex = useMemo(() => buildGitStatusIndex(gitStatuses), [gitStatuses]);
  const gitStatsIndex = useMemo(() => buildGitStatsIndex(gitStats), [gitStats]);
  const refreshGitStatus = useCallback(() => setGitRefresh((revision) => revision + 1), []);
  return { gitRepository, gitStatusIndex, gitStatsIndex, refreshGitStatus };
}
