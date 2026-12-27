import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { workspaceFiles } from "../../lib/workspace";
import type { FileListEntry } from "../../lib/workspace/workspace-files";

export function useWorkspaceFileSearch(
  cwd: string,
  fullTreeMode: boolean,
  t: TFunction,
  toast: (message: string, kind: "error") => void,
) {
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FileListEntry[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const normalizedSearch = searchQuery.trim();
  useEffect(() => {
    setSearchQuery("");
    setSearchResults([]);
    setSearchError(null);
  }, [cwd]);

  useEffect(() => {
    if (!fullTreeMode || !normalizedSearch) {
      setSearchResults([]);
      setSearchLoading(false);
      setSearchError(null);
      return;
    }
    const controller = new AbortController();
    // Treat the debounce window as loading; otherwise an empty result flashes
    // before the search has actually run.
    setSearchLoading(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void workspaceFiles
        .search(cwd, normalizedSearch, controller.signal)
        .then((results) => {
          if (controller.signal.aborted) return;
          setSearchResults(results);
          setSearchError(null);
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          const message = error instanceof Error ? error.message : t("files.searchError");
          // The previous query's rows no longer describe this search.
          setSearchResults([]);
          setSearchError(message);
          toast(message, "error");
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearchLoading(false);
        });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [cwd, normalizedSearch, fullTreeMode, searchAttempt, t, toast]);

  const retrySearch = () => setSearchAttempt((attempt) => attempt + 1);

  return {
    searchQuery,
    setSearchQuery,
    normalizedSearch,
    searchResults,
    searchLoading,
    searchError,
    retrySearch,
  };
}
